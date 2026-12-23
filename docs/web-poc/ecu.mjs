// Mock gs_usb USBDevice with a frame-level ECU (Ford-style PBL/SBL) behind it.
// The bus is paced: each frame occupies `bitsPerFrame/bitrate`; bitrate 0 = instant.
const now = () => performance.now();
export class MockDevice {
  constructor({ tx = 0x730, rx = 0x738, bitrate = 500000, maxBlock = 0x82, seed, key, dids = {}, usbLatency = 0 }) {
    Object.assign(this, { tx, rx, bitrate, maxBlock, seed, key, dids, usbLatency });
    this.inq = []; this.inw = []; this.busFree = 0; this.sched = []; this.pumping = false;
    this.mem = []; this.erased = []; this.log = []; this.asm = null; this.dl = null; this.unlocked = false;
    this.stats = { frames: 0, ka: 0, kaMidTransfer: 0, bcast: {}, seqErr: 0, services: {} };
  }
  async controlTransferOut(s, d) { if (s.request === 2) this.channel = s.value; return { status: 'ok' }; }
  async controlTransferIn(s, n) { const v = new DataView(new ArrayBuffer(n)); if (s.request === 4) v.setUint32(4, 36000000, true); return { status: 'ok', data: v }; }
  // --- time-ordered event pump: spins on setImmediate/MessageChannel for sub-ms pacing
  at(t, f) { this.sched.push([t, f]); this.sched.sort((a, b) => a[0] - b[0]); if (!this.pumping) { this.pumping = true; this.pump(); } }
  pump() {
    while (this.sched.length && this.sched[0][0] <= now()) this.sched.shift()[1]();
    if (this.sched.length) MockDevice.yield(() => this.pump()); else this.pumping = false;
  }
  slot() { const d = this.bitrate ? 111 * 1.1 / this.bitrate * 1000 : 0; this.busFree = Math.max(this.busFree, now()) + d; this.stats.frames++; return this.busFree; }
  deliver(buf) { const go = () => { const w = this.inw.shift(); const m = { status: 'ok', data: new DataView(buf) }; w ? w(m) : this.inq.push(m); }; this.usbLatency ? this.at(now() + this.usbLatency, go) : go(); }
  transferIn() { return this.inq.length ? Promise.resolve(this.inq.shift()) : new Promise(r => this.inw.push(r)); }
  async transferOut(ep, buf) {
    const c = buf.slice(0), v = new DataView(c);
    this.at(this.slot(), () => { this.deliver(c); this.onFrame(v.getUint32(4, true), new Uint8Array(c, 12, 8)); });
    return { status: 'ok' };
  }
  emit(d) {
    this.at(this.slot(), () => { const b = new ArrayBuffer(20), v = new DataView(b); v.setUint32(0, 0xffffffff, true); v.setUint32(4, this.rx, true); v.setUint8(8, 8); v.setUint8(9, this.channel ?? 0); new Uint8Array(b, 12, 8).set(d); this.deliver(b); });
  }
  reply(p) { // single frames plus a minimal multi-frame sender
    if (p.length < 8) return this.emit([p.length, ...p]);
    this.emit([0x10 | p.length >> 8, p.length & 255, ...p.slice(0, 6)]);
    this.afterFc = () => { for (let o = 6, s = 1; o < p.length; o += 7, s = (s + 1) & 15) this.emit([0x20 | s, ...p.slice(o, o + 7)]); };
  }
  onFrame(id, d) {
    if (id !== this.tx) { const k = id.toString(16) + '#' + [...d.slice(1, 1 + d[0])].map(x => x.toString(16).padStart(2, '0')).join(''); this.stats.bcast[k] = (this.stats.bcast[k] ?? 0) + 1; return; }
    const t = d[0] >> 4;
    if (t === 0) {
      const p = [...d.slice(1, 1 + (d[0] & 15))];
      if (p[0] === 0x3e && p[1] === 0x80) { this.stats.ka++; if (this.asm) { this.stats.kaMidTransfer++; this.asm = null; } return; }
      this.asm = null; this.uds(p);
    } else if (t === 1) { this.asm = { n: (d[0] & 15) << 8 | d[1], b: [...d.slice(2)], sn: 1 }; this.emit([0x30, 0, 0]); }
    else if (t === 2) {
      if (!this.asm) return;
      if ((d[0] & 15) !== this.asm.sn) { this.stats.seqErr++; this.asm = null; return; }
      this.asm.sn = (this.asm.sn + 1) & 15; for (let i = 1; i < 8; i++) this.asm.b.push(d[i]);
      if (this.asm.b.length >= this.asm.n) { const p = this.asm.b.slice(0, this.asm.n); this.asm = null; this.uds(p); }
    } else if (t === 3) { const f = this.afterFc; this.afterFc = null; f?.(); }
  }
  uds(p) {
    const sid = p[0]; this.stats.services[sid.toString(16)] = (this.stats.services[sid.toString(16)] ?? 0) + 1;
    const u32 = o => ((p[o] << 24) | (p[o + 1] << 16) | (p[o + 2] << 8) | p[o + 3]) >>> 0;
    const neg = n => this.reply([0x7f, sid, n]);
    if (sid !== 0x36) this.log.push(p.slice(0, 14).map(x => x.toString(16).padStart(2, '0')).join(''));
    switch (sid) {
      case 0x3e: return this.reply([0x7e, 0]);
      case 0x22: { const v = this.dids[(p[1] << 8 | p[2]).toString(16).toUpperCase()]; return v ? this.reply([0x62, p[1], p[2], ...new TextEncoder().encode(v)]) : neg(0x31); }
      case 0x10: return this.reply([0x50, p[1], 0, 0x19, 1, 0xf4]);
      case 0x27: if (p[1] & 1) return this.reply([0x67, p[1], ...this.seed]);
        if (p.slice(2).join() !== this.key.join()) return neg(0x35); this.unlocked = true; return this.reply([0x67, p[1]]);
      case 0x34: if (!this.unlocked) return neg(0x33); this.dl = { a: u32(3), n: u32(7), b: [], bc: 1 }; return this.reply([0x74, 0x20, this.maxBlock >> 8, this.maxBlock & 255]);
      case 0x36: { const dl = this.dl; if (!dl) return neg(0x24); if (p[1] !== (dl.bc & 255)) return neg(0x73); dl.bc++; for (let i = 2; i < p.length; i++) dl.b.push(p[i]); return this.reply([0x76, p[1]]); }
      case 0x37: { const dl = this.dl; this.dl = null; if (!dl || dl.b.length !== dl.n) return neg(0x24); this.mem.push([dl.a, Uint8Array.from(dl.b)]); return this.reply([0x77]); }
      case 0x31: { const rid = p[2] << 8 | p[3];
        if (rid === 0xff00) { this.erased.push([u32(4), u32(8)]); neg(0x78); return this.at(now() + 300, () => this.reply([0x71, 1, 0xff, 0, 0x10])); }
        return this.reply([0x71, 1, p[2], p[3], 0x10, ...(rid === 0x304 ? [2] : [])]); }
      case 0x11: return this.reply([0x51, p[1]]);
      default: return neg(0x11);
    }
  }
}
MockDevice.yield = typeof setImmediate === 'function' ? setImmediate
  : (() => { const c = new MessageChannel(), q = []; c.port1.onmessage = () => q.shift()(); return f => { q.push(f); c.port2.postMessage(0); }; })();
