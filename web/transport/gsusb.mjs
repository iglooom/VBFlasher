// gs_usb (candleLight / budgetcan) over a WebUSB USBDevice.
//
// Only the WebUSB surface is used (controlTransferIn/Out, transferIn/Out), so
// the same code takes a navigator.usb device or the mock in ../test/ecu.mjs.
//
// Several channels live on one USB interface: the channel index goes in the
// control transfer's wValue AND in every host frame, and received frames are
// dispatched by the channel byte. Bit timing is computed the way the Linux
// driver does it (87.5 % sample point, exact divisor) and then checked against
// the device's own BT_CONST limits, so a browser session uses the same timing
// as `ip link` did.
import { IsoTp } from './isotp.mjs';

const BREQ = { HOST_FORMAT: 0, BITTIMING: 1, MODE: 2, BT_CONST: 4, DEVICE_CONFIG: 5 };
const RX_ECHO = 0xffffffff;                    // echo_id of a received (not transmitted) frame
const ERR_FLAG = 0x20000000;                   // CAN_ERR_FLAG in the frame's can_id
const FRAME = 20;                              // sizeof(struct gs_host_frame), classic CAN

const ECOMM = m => new Error(`ECOMM: ${m}`);

export class GsUsb {
  constructor(dev, { ifc = 0, epIn = 1, epOut = 2, note = () => {} } = {}) {
    Object.assign(this, { dev, ifc, epIn, epOut, note });
    this.listeners = new Map();                // channel -> Set(fn)
    this.started = new Set();
    this.credits = 10;                         // TX echo credits: frames in flight
    this.waiters = [];
    this.echo = 0;
    this.pending = new Map();
    this.errors = 0;
    this.running = false;
    this.lost = false;
    this.channels = 1;
  }

  ctl(request, data, value = 0) {
    return this.dev.controlTransferOut(
      { requestType: 'vendor', recipient: 'interface', request, value, index: this.ifc }, data);
  }

  async ctlIn(request, value, length) {
    const r = await this.dev.controlTransferIn(
      { requestType: 'vendor', recipient: 'interface', request, value, index: this.ifc }, length);
    if (!r.data || r.data.byteLength < length) throw ECOMM(`short answer to vendor request ${request}`);
    return r.data;
  }

  /** Read the device layout. Must run before start(). */
  async open() {
    await this.ctl(BREQ.HOST_FORMAT, new Uint32Array([0xbeef]).buffer, 1);
    const cfg = await this.ctlIn(BREQ.DEVICE_CONFIG, 1, 12);
    this.channels = cfg.getUint8(3) + 1;       // gs_device_config.icount is "channels - 1"
    this.sw = cfg.getUint32(4, true);
    this.hw = cfg.getUint32(8, true);
    this.running = true;
    for (let i = 0; i < 4; i++) this.reader();  // several IN transfers in flight
    return this;
  }

  async btConst(channel) {
    const d = await this.ctlIn(BREQ.BT_CONST, channel, 40);
    return {
      feature: d.getUint32(0, true), clock: d.getUint32(4, true),
      tseg1Min: d.getUint32(8, true), tseg1Max: d.getUint32(12, true),
      tseg2Min: d.getUint32(16, true), tseg2Max: d.getUint32(20, true),
      sjwMax: d.getUint32(24, true), brpMin: d.getUint32(28, true),
      brpMax: d.getUint32(32, true), brpInc: d.getUint32(36, true),
    };
  }

  /**
   * Bit timing identical to the kernel driver's for the buses in use:
   * 36 MHz / 500 k -> prop 3, seg1 3, seg2 1, sjw 1, brp 9.
   */
  static timing(bt, bitrate) {
    for (const tq of [16, 8, 24, 20, 12, 10]) {
      if (bt.clock % (bitrate * tq)) continue;
      const brp = bt.clock / (bitrate * tq);
      const seg2 = Math.round(tq / 8);          // 87.5 % sample point
      const tseg1 = tq - 1 - seg2;
      const prop = tseg1 >> 1;
      const t = { prop, seg1: tseg1 - prop, seg2, sjw: 1, brp };
      const bad = GsUsb.check(bt, t);
      if (!bad) return t;
    }
    throw new Error(`no bit timing for ${bitrate} bit/s at ${bt.clock} Hz within the adapter's limits`);
  }

  /** Reason the timing is outside BT_CONST, or null. */
  static check(bt, t) {
    const tseg1 = t.prop + t.seg1;
    if (tseg1 < bt.tseg1Min || tseg1 > bt.tseg1Max) return `tseg1 ${tseg1} outside ${bt.tseg1Min}..${bt.tseg1Max}`;
    if (t.seg2 < bt.tseg2Min || t.seg2 > bt.tseg2Max) return `tseg2 ${t.seg2} outside ${bt.tseg2Min}..${bt.tseg2Max}`;
    if (t.sjw > bt.sjwMax) return `sjw ${t.sjw} above ${bt.sjwMax}`;
    if (t.brp < bt.brpMin || t.brp > bt.brpMax) return `brp ${t.brp} outside ${bt.brpMin}..${bt.brpMax}`;
    if (bt.brpInc > 1 && (t.brp - bt.brpMin) % bt.brpInc) return `brp ${t.brp} is not a multiple of ${bt.brpInc}`;
    return null;
  }

  async start(channel, bitrate) {
    if (!this.running) throw ECOMM('adapter is not open');
    const bt = await this.btConst(channel);
    const t = GsUsb.timing(bt, bitrate);
    await this.ctl(BREQ.BITTIMING,
      new Uint32Array([t.prop, t.seg1, t.seg2, t.sjw, t.brp]).buffer, channel);
    await this.ctl(BREQ.MODE, new Uint32Array([1, 0]).buffer, channel);   // GS_CAN_MODE_START
    this.started.add(channel);
    this.note(`channel ${channel}: ${bitrate / 1000} kbit/s, prop ${t.prop} seg1 ${t.seg1} `
      + `seg2 ${t.seg2} sjw ${t.sjw} brp ${t.brp} at ${bt.clock / 1e6} MHz`);
  }

  async stop(channel) {
    if (!this.started.delete(channel)) return;
    try { await this.ctl(BREQ.MODE, new Uint32Array([0, 0]).buffer, channel); }
    catch { /* unplugged: nothing left to stop */ }
  }

  async stopAll() { for (const c of [...this.started]) await this.stop(c); }

  async close() {
    this.running = false;
    await this.stopAll();
  }

  die(e) {
    this.running = false;
    for (const w of this.waiters.splice(0)) w(ECOMM(e.message));
    if (!this.lost) { this.lost = true; this.onLost?.(e); }
  }

  async reader() {
    while (this.running) {
      let r;
      try { r = await this.dev.transferIn(this.epIn, 64); }
      catch (e) { if (this.running) this.die(e); return; }
      if (r.status === 'stall') { await this.dev.clearHalt('in', this.epIn); continue; }
      const d = r.data;
      if (!d || d.byteLength < FRAME) continue;
      const echo = d.getUint32(0, true), id = d.getUint32(4, true);
      if (echo !== RX_ECHO) {                  // TX completion: the frame reached the wire
        this.credits++;
        this.waiters.shift()?.();
        const p = this.pending.get(echo);
        this.pending.delete(echo);
        p?.();
        continue;
      }
      const channel = d.getUint8(9);
      if (id & ERR_FLAG) { this.errors++; continue; }
      const data = new Uint8Array(d.buffer.slice(d.byteOffset + 12, d.byteOffset + 12 + d.getUint8(8)));
      for (const l of this.listeners.get(channel) ?? []) l(id & 0x1fffffff, data);
    }
  }

  /** Resolve when the frame is queued, or (wantEcho) when it is on the wire. */
  async send(channel, id, bytes, wantEcho = false) {
    if (!this.running) throw ECOMM('adapter is gone');
    while (this.credits <= 0) {
      const err = await new Promise(r => this.waiters.push(r));
      if (err) throw err;
    }
    this.credits--;
    const echo = this.echo = (this.echo + 1) & 0xffff;
    const b = new ArrayBuffer(FRAME), v = new DataView(b);
    v.setUint32(0, echo, true);
    v.setUint32(4, id, true);
    v.setUint8(8, bytes.length);
    v.setUint8(9, channel);
    new Uint8Array(b, 12, 8).set(bytes.slice(0, 8));
    const done = wantEcho ? new Promise(r => this.pending.set(echo, r)) : null;
    try {
      const t = this.dev.transferOut(this.epOut, b);
      await (done ?? t);
    } catch (e) {
      this.die(e);
      throw ECOMM(e.message);
    }
  }

  /** One channel as the link object IsoTp expects. */
  view(channel) {
    if (!this.listeners.has(channel)) this.listeners.set(channel, new Set());
    const set = this.listeners.get(channel);
    return {
      send: (id, bytes, wantEcho) => this.send(channel, id, bytes, wantEcho),
      add: fn => set.add(fn),
      remove: fn => set.delete(fn),
    };
  }

  isotp(channel, tx, rx, opts) { return new IsoTp(this.view(channel), tx, rx, opts); }
}
