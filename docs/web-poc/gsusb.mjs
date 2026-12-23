// Browser-side transport: gs_usb over a WebUSB USBDevice, plus ISO-TP.
// Only uses the WebUSB surface (controlTransferIn/Out, transferIn/Out), so the
// same code takes navigator.usb devices or the mock in ecu.mjs.
const BREQ = { HOST_FORMAT: 0, BITTIMING: 1, MODE: 2, BT_CONST: 4, DEVICE_CONFIG: 5 };
const RX_ECHO = 0xffffffff;

export class GsUsb {
  constructor(dev, { epIn = 1, epOut = 2, ifc = 0 } = {}) {
    Object.assign(this, { dev, epIn, epOut, ifc });
    this.listeners = new Set(); this.credits = 10; this.waiters = []; this.echo = 0;
    this.pending = new Map(); this.running = false;
  }
  ctl(request, data, value = 0) {
    return this.dev.controlTransferOut({ requestType: 'vendor', recipient: 'interface', request, value, index: this.ifc }, data);
  }
  async start(channel, bitrate) {
    this.channel = channel;
    await this.ctl(BREQ.HOST_FORMAT, new Uint32Array([0xbeef]).buffer, 1);
    const bt = (await this.dev.controlTransferIn({ requestType: 'vendor', recipient: 'interface', request: BREQ.BT_CONST, value: channel, index: this.ifc }, 40)).data;
    const clock = bt.getUint32(4, true);
    let best;                                   // 87.5 % sample point, exact divisor only
    for (const tq of [16, 8, 24]) if (clock % (bitrate * tq) === 0) { best = tq; break; }
    if (!best) throw new Error(`no exact bit timing for ${bitrate} at ${clock}`);
    const t2 = best / 8, t1 = best - 1 - t2;
    const prop = t1 >> 1;                       // same split as the Linux driver
    await this.ctl(BREQ.BITTIMING, new Uint32Array([prop, t1 - prop, t2, 1, clock / (bitrate * best)]).buffer, channel);
    await this.ctl(BREQ.MODE, new Uint32Array([1, 0]).buffer, channel);
    this.running = true;
    for (let i = 0; i < 4; i++) this.reader();   // several IN transfers in flight
  }
  async stop() { this.running = false; await this.ctl(BREQ.MODE, new Uint32Array([0, 0]).buffer, this.channel); }
  async reader() {
    while (this.running) {
      let r;
      try { r = await this.dev.transferIn(this.epIn, 64); }
      catch (e) { if (this.running) { this.running = false; this.onError?.(e); } return; }
      if (r.status === 'stall') { await this.dev.clearHalt('in', this.epIn); continue; }
      const d = r.data;
      if (!d || d.byteLength < 20) continue;
      const echo = d.getUint32(0, true), id = d.getUint32(4, true);
      if (echo !== RX_ECHO) {                    // TX completion: frame was on the wire
        this.credits++; this.waiters.shift()?.();
        const p = this.pending.get(echo); this.pending.delete(echo); p?.();
        continue;
      }
      if (d.getUint8(9) !== this.channel) continue;
      if (id & 0x20000000) { this.errors = (this.errors ?? 0) + 1; continue; }   // CAN error frame
      const data = new Uint8Array(d.buffer.slice(d.byteOffset + 12, d.byteOffset + 12 + d.getUint8(8)));
      for (const l of this.listeners) l(id, data);
    }
  }
  async send(id, bytes, wantEcho = false) {      // resolves when queued, or when on the wire
    while (this.credits <= 0) await new Promise(r => this.waiters.push(r));
    this.credits--;
    const echo = this.echo = (this.echo + 1) & 0xffff;
    const b = new ArrayBuffer(20), v = new DataView(b);
    v.setUint32(0, echo, true); v.setUint32(4, id, true); v.setUint8(8, 8); v.setUint8(9, this.channel);
    new Uint8Array(b, 12, 8).set(bytes);         // zero padded to DLC 8
    const done = wantEcho ? new Promise(r => this.pending.set(echo, r)) : null;
    const t = this.dev.transferOut(this.epOut, b);
    await (done ?? t);
  }
}

export class IsoTp {
  constructor(can, tx, rx) {
    Object.assign(this, { can, tx, rx }); this.q = []; this.w = null; this.r = null; this.fc = null;
    this.l = (id, d) => { if (id === rx) this.onFrame(d); }; can.listeners.add(this.l);
  }
  close() { this.can.listeners.delete(this.l); }
  flush() { this.q.length = 0; }
  push(m) { if (this.w) { const w = this.w; this.w = null; w(m); } else this.q.push(m); }
  onFrame(d) {
    const t = d[0] >> 4;
    if (t === 0) this.push(d.slice(1, 1 + (d[0] & 15)));
    else if (t === 1) { this.r = { n: ((d[0] & 15) << 8) | d[1], b: [...d.slice(2)], sn: 1 }; this.can.send(this.tx, [0x30, 0, 0]); }
    else if (t === 2 && this.r) {
      if ((d[0] & 15) !== this.r.sn) { this.r = null; return; }
      this.r.sn = (this.r.sn + 1) & 15; this.r.b.push(...d.slice(1));
      if (this.r.b.length >= this.r.n) { const m = Uint8Array.from(this.r.b.slice(0, this.r.n)); this.r = null; this.push(m); }
    } else if (t === 3) this.fc?.(d);
  }
  waitFc() {
    return new Promise((ok, bad) => {
      const t = setTimeout(() => { this.fc = null; bad(new Error('ECOMM')); }, 1000);
      this.fc = d => { clearTimeout(t); this.fc = null; ok(d); };
    });
  }
  async send(p) {
    p = Uint8Array.from(p);
    if (p.length < 8) return this.can.send(this.tx, [p.length, ...p]);
    let fc = this.waitFc();
    await this.can.send(this.tx, [0x10 | (p.length >> 8), p.length & 255, ...p.slice(0, 6)]);
    let off = 6, sn = 1;
    while (off < p.length) {
      const f = await fc; let bs = f[1] || Infinity; const st = f[2];
      if ((f[0] & 15) === 1) { fc = this.waitFc(); continue; }
      if ((f[0] & 15) === 2) throw new Error('ECOMM');
      while (off < p.length && bs-- > 0) {
        const last = off + 7 >= p.length;
        if (last || bs <= 0) fc = last ? null : this.waitFc();
        await this.can.send(this.tx, [0x20 | sn, ...p.slice(off, off + 7)], last);
        off += 7; sn = (sn + 1) & 15;
        if (st) await new Promise(r => setTimeout(r, st <= 127 ? st : 1));
      }
    }
  }
  recv(ms) {
    if (this.q.length) return Promise.resolve(this.q.shift());
    return new Promise(res => {
      const t = setTimeout(() => { this.w = null; res(undefined); }, ms);
      this.w = m => { clearTimeout(t); res(m); };
    });
  }
}
