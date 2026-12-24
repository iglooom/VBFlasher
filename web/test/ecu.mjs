// Frame-level mock of a Ford bus: several modules on several buses, a gs_usb
// USBDevice in front of them, and a fake STN chip behind a fake SerialPort.
//
// Everything is driven by one time-ordered pump so a bus can be paced
// realistically (a frame occupies bitsPerFrame/bitrate; bitrate 0 = instant)
// and consecutive frames can be slowed down the way a PCM does (~30 ms).
//
// Used by the tests and by MockAdapter, which is what the page offers as
// "mock" so the whole UI can be tried with no hardware attached.
const yieldTo = typeof setImmediate === 'function' ? setImmediate
  : (() => {
    const c = new MessageChannel(), q = [];
    c.port1.onmessage = () => q.shift()();
    return f => { q.push(f); c.port2.postMessage(0); };
  })();

const now = () => (typeof performance === 'object' ? performance.now() : Date.now());
const hex = p => [...p].map(b => b.toString(16).padStart(2, '0')).join('').toUpperCase();
const bytes = h => Uint8Array.from(h.match(/../g) ?? [], x => parseInt(x, 16));
const ascii = s => new TextEncoder().encode(s);

/**
 * The universal Ford SecurityAccess keygen, ported from ford_seckey.py so the
 * emulated modules answer the same key the real ones do. Checked against the
 * published vector in the tests (seed 1F7C69, secret 0000FA5FC0 -> 9A64CE).
 */
export function fordKey(seed3, secretHex) {
  const s = bytes(secretHex);
  if (s.length !== 5) throw new Error(`secret must be 5 bytes, got ${s.length}`);
  const seed = Uint8Array.from(seed3);
  const seedInt = ((seed[0] << 16) + (seed[1] << 8) + seed[2]) >>> 0;
  const orEd = (((seedInt & 0xff0000) >>> 16) | (seedInt & 0xff00)
    | (s[0] * 0x1000000) | ((seedInt & 0xff) << 16)) >>> 0;
  let m = 0xc541a9;
  const rnd = (inbit, mm) => {
    const a = ((inbit ^ (mm & 1)) << 23) >>> 0;
    const v = (a | (mm >>> 1)) >>> 0;
    const t = (v & 0x800000) >>> 23;
    return ((v & 0xef6fd7)
      | ((((v & 0x100000) >>> 20) ^ t) << 20)
      | (((((mm >>> 1) & 0x8000) >>> 15) ^ t) << 15)
      | (((((mm >>> 1) & 0x1000) >>> 12) ^ t) << 12)
      | (32 * ((((mm >>> 1) & 0x20) >>> 5) ^ t))
      | (8 * ((((mm >>> 1) & 8) >>> 3) ^ t))) >>> 0;
  };
  for (let i = 0; i < 32; i++) m = rnd((orEd >>> i) & 1, m);
  const w = ((s[4] * 0x1000000) | (s[3] << 16) | (s[2] << 8) | s[1]) >>> 0;
  for (let j = 0; j < 32; j++) m = rnd((w >>> j) & 1, m);
  const key = ((((m & 0xf0000) >>> 16) | (16 * (m & 0xf))
    | ((((m & 0xf00000) >>> 20) | ((m & 0xf000) >>> 8)) << 8)
    | (((m & 0xff0) >>> 4) << 16)) >>> 0);
  return Uint8Array.from([(key & 0xff0000) >>> 16, (key & 0xff00) >>> 8, key & 0xff]);
}

export class Pump {
  constructor() { this.sched = []; this.pumping = false; }
  at(t, f) {
    this.sched.push([t, f]);
    this.sched.sort((a, b) => a[0] - b[0]);
    // Never run inline: nothing on a real bus happens inside the caller's own
    // stack frame, and code that sends then arms a listener must still work.
    if (!this.pumping) { this.pumping = true; yieldTo(() => this.run()); }
  }
  run() {
    while (this.sched.length && this.sched[0][0] <= now()) this.sched.shift()[1]();
    if (this.sched.length) yieldTo(() => this.run());
    else this.pumping = false;
  }
}

export class MockBus {
  constructor({ name = 'HS-CAN', bitrate = 500000, pump = new Pump() } = {}) {
    Object.assign(this, { name, bitrate, pump });
    this.subs = new Set();
    this.busFree = 0;
    this.frames = 0;
    this.log = [];                              // [[t, id, hex]] every frame on the wire
    this.down = false;
  }
  slot() {
    const d = this.bitrate ? 111 * 1.1 / this.bitrate * 1000 : 0;
    this.busFree = Math.max(this.busFree, now()) + d;
    this.frames++;
    return this.busFree;
  }
  /** Put one frame on the wire; `from` does not hear its own frame. */
  tx(id, data, from, extraDelay = 0) {
    if (this.down) return now();
    const t = this.slot() + extraDelay;
    const copy = Uint8Array.from(data);
    this.pump.at(t, () => {
      this.log.push([t, id, hex(copy)]);
      for (const s of [...this.subs]) if (s !== from) s.rx(id, copy);
    });
    return t;
  }
  add(s) { this.subs.add(s); return s; }
  remove(s) { this.subs.delete(s); }
}

// --------------------------------------------------------------------------
// One module. The UDS state machine is deliberately strict: it refuses writes
// without the session and unlock the real modules require, so the guard and
// the operation order are exercised for real.
// --------------------------------------------------------------------------
export class MockEcu {
  constructor(o) {
    Object.assign(this, {
      name: 'ECU', txid: 0x726, rxid: null, bus: null,
      dids: {}, writable: [], dtcs: [], avail: 0x09,
      maxBlock: 0x0402, cfDelay: 0, fcBs: 0, fcSt: 0,
      sessions: [0x01, 0x02, 0x03, 0x60],
      levels: { 1: '1F7C69' },                 // seed per odd 27 sub-function
      secrets: { 1: '0000FA5FC0' },            // 5-byte Ford secret per level
      keyFor: null,                            // (level, seed) -> expected key
      seeds: {}, ccc: null, eraseLen: 0x4000,
      requireUnlock: [0x2e, 0x34, 0x35, 0x36, 0x37, 0x31],
      pending: {},                             // service -> how many 0x78 first
      nrc: {},                                 // service -> NRC to answer instead
      drop: [],                                // services that answer nothing
    }, o);
    this.rx_id = this.rxid ?? this.txid + 8;
    this.session = 1;
    this.unlocked = null;
    this.dl = null; this.ul = null;
    this.erased = []; this.written = [];
    this.sblRunning = false;
    this.log = [];                              // request payloads as hex
    this.asm = null;
    this.waits = {};
  }

  attach(bus) { this.busRef = bus; bus.add(this); return this; }

  // -- ISO-TP ------------------------------------------------------------
  rx(id, d) {
    if (id !== this.txid) return;
    const t = d[0] >> 4;
    if (t === 0) {
      const n = d[0] & 15;
      if (!n) return;
      this.handle([...d.slice(1, 1 + n)]);
    } else if (t === 1) {
      this.asm = { n: ((d[0] & 15) << 8) | d[1], b: [...d.slice(2)], sn: 1, cf: 0 };
      this.busRef.tx(this.rx_id, [0x30, this.fcBs, this.fcSt], this);
    } else if (t === 2) {
      if (!this.asm) return;
      if ((d[0] & 15) !== this.asm.sn) { this.asm = null; this.seqErr = (this.seqErr ?? 0) + 1; return; }
      this.asm.sn = (this.asm.sn + 1) & 15;
      this.asm.b.push(...d.slice(1));
      this.asm.cf++;
      if (this.asm.b.length >= this.asm.n) {
        const p = this.asm.b.slice(0, this.asm.n);
        this.asm = null;
        this.handle(p);
      } else if (this.fcBs && this.asm.cf % this.fcBs === 0) {
        this.busRef.tx(this.rx_id, [0x30, this.fcBs, this.fcSt], this);   // next block
      }
    } else if (t === 3) {
      const f = this.afterFc; this.afterFc = null; f?.(d);
    }
  }

  reply(p) {
    p = Uint8Array.from(p);
    if (p.length <= 7) { this.busRef.tx(this.rx_id, [p.length, ...p], this); return; }
    this.busRef.tx(this.rx_id, [0x10 | (p.length >> 8), p.length & 255, ...p.slice(0, 6)], this);
    this.afterFc = () => {
      let extra = 0;
      for (let o = 6, s = 1; o < p.length; o += 7, s = (s + 1) & 15) {
        extra += this.cfDelay;                  // paced consecutive frames
        this.busRef.tx(this.rx_id, [0x20 | s, ...p.slice(o, o + 7)], this, extra);
      }
    };
  }

  // -- UDS ---------------------------------------------------------------
  handle(p) {
    const sid = p[0];
    this.log.push(hex(p));
    if (this.drop.includes(sid)) return;                        // module says nothing
    if (this.nrc[sid] !== undefined) return this.neg(sid, this.nrc[sid]);
    const waits = this.pending[sid] ?? 0;
    const seen = this.waits[sid] ?? 0;
    if (seen < waits) {                                          // 7F xx 78 then the answer
      this.waits[sid] = seen + 1;
      this.neg(sid, 0x78);
      this.busRef.pump.at(now() + 40, () => this.handle(p));
      return;
    }
    this.waits[sid] = 0;
    return this.service(p);
  }

  neg(sid, code) { this.reply([0x7f, sid, code]); }

  /** The key this module expects for `level`: the real Ford keygen by default. */
  key(level, seed) {
    if (this.keyFor) return this.keyFor(level, seed);
    const secret = this.secrets?.[level];
    if (!secret || !seed) return null;
    return fordKey(seed, secret);
  }

  locked(sid) {
    return this.requireUnlock.includes(sid) && this.unlocked === null;
  }

  service(p) {
    const sid = p[0];
    const u32 = o => ((p[o] << 24) | (p[o + 1] << 16) | (p[o + 2] << 8) | p[o + 3]) >>> 0;
    if (this.locked(sid)) return this.neg(sid, 0x33);
    switch (sid) {
      case 0x3e: return (p[1] & 0x80) ? undefined : this.reply([0x7e, 0]);
      case 0x10: {
        if (!this.sessions.includes(p[1])) return this.neg(sid, 0x12);
        this.session = p[1];
        return this.reply([0x50, p[1], 0, 0x19, 1, 0xf4]);
      }
      case 0x11: {
        this.session = 1; this.unlocked = null; this.sblRunning = false;
        return this.reply([0x51, p[1]]);
      }
      case 0x14: {
        if (p.length !== 4) return this.neg(sid, 0x13);
        this.cleared = (this.cleared ?? 0) + 1;
        this.dtcs = [];
        return this.reply([0x54]);
      }
      case 0x19: {
        if (p[1] !== 0x02) return this.neg(sid, 0x12);
        const body = [];
        for (const [code, status] of this.dtcs) {
          if (!(status & p[2])) continue;
          body.push((code >> 16) & 255, (code >> 8) & 255, code & 255, status);
        }
        return this.reply([0x59, 0x02, this.avail, ...body]);
      }
      case 0x22: {
        const key = hex([p[1], p[2]]);
        const v = this.dids[key];
        if (v === undefined) return this.neg(sid, 0x31);
        const data = typeof v === 'string' ? ascii(v) : Uint8Array.from(v);
        return this.reply([0x62, p[1], p[2], ...data]);
      }
      case 0x2e: {
        const key = hex([p[1], p[2]]);
        if (!this.writable.includes(key)) return this.neg(sid, 0x31);
        if (this.session === 1) return this.neg(sid, 0x7f);      // serviceNotSupportedInActiveSession
        this.dids[key] = Uint8Array.from(p.slice(3));
        return this.reply([0x6e, p[1], p[2]]);
      }
      case 0x27: {
        const lvl = p[1];
        if (lvl & 1) {                                           // requestSeed
          const s = this.levels[lvl];
          if (!s) return this.neg(sid, 0x12);
          this.seed = bytes(s);
          this.seedLevel = lvl;
          return this.reply([0x67, lvl, ...this.seed]);
        }
        const want = this.key(lvl - 1, this.seed);               // sendKey
        if (!want) return this.neg(sid, 0x35);
        if (hex(p.slice(2)) !== hex(want)) { this.badKeys = (this.badKeys ?? 0) + 1; return this.neg(sid, 0x35); }
        this.unlocked = lvl - 1;
        return this.reply([0x67, lvl]);
      }
      case 0x31: {
        const rid = (p[2] << 8) | p[3];
        if (rid === 0xff00) {
          this.erased.push([u32(4), u32(8)]);
          return this.reply([0x71, 1, 0xff, 0, 0x10]);
        }
        if (rid === 0x0301) { this.sblRunning = true; return this.reply([0x71, 1, 0x03, 0x01, 0x10]); }
        if (rid === 0x0304) return this.reply([0x71, 1, 0x03, 0x04, 0x10, 2]);
        return this.neg(sid, 0x31);
      }
      case 0x34: {
        this.dl = { addr: u32(3), len: u32(7), b: [], bc: 1 };
        return this.reply([0x74, 0x20, this.maxBlock >> 8, this.maxBlock & 255]);
      }
      case 0x35: {
        const addr = u32(3), len = u32(7);
        this.ul = { addr, len, off: 0, bc: 1 };
        return this.reply([0x75, 0x20, this.maxBlock >> 8, this.maxBlock & 255]);
      }
      case 0x36: {
        if (this.ul) {                                           // upload: reply carries data
          const u = this.ul;
          if (p[1] !== (u.bc & 255)) return this.neg(sid, 0x73);
          const chunk = Math.min(this.maxBlock - 2, u.len - u.off);
          const out = this.read(u.addr + u.off, chunk);
          u.off += chunk; u.bc++;
          return this.reply([0x76, p[1], ...out]);
        }
        const dl = this.dl;
        if (!dl) return this.neg(sid, 0x24);
        if (p[1] !== (dl.bc & 255)) return this.neg(sid, 0x73);
        dl.bc++;
        for (let i = 2; i < p.length; i++) dl.b.push(p[i]);
        this.maxSeenRequest = Math.max(this.maxSeenRequest ?? 0, p.length);
        return this.reply([0x76, p[1]]);
      }
      case 0x37: {
        if (this.ul) { this.ul = null; return this.reply([0x77]); }
        const dl = this.dl; this.dl = null;
        if (!dl) return this.neg(sid, 0x24);
        if (dl.b.length !== dl.len) return this.neg(sid, 0x24);
        this.write(dl.addr, Uint8Array.from(dl.b));
        this.written.push([dl.addr, dl.b.length]);
        return this.reply([0x77]);
      }
      default: return this.neg(sid, 0x11);
    }
  }

  // -- memory ------------------------------------------------------------
  read(addr, n) {
    const out = new Uint8Array(n).fill(0xff);
    if (this.ccc && addr >= this.ccc.addr && addr < this.ccc.addr + this.ccc.data.length) {
      const o = addr - this.ccc.addr;
      out.set(this.ccc.data.subarray(o, Math.min(o + n, this.ccc.data.length)));
    }
    return out;
  }
  write(addr, data) {
    if (this.ccc && addr === this.ccc.addr) {
      this.ccc.data = Uint8Array.from(data.subarray(0, this.ccc.data.length));
    }
  }
}

// --------------------------------------------------------------------------
// gs_usb USBDevice over one or more MockBus objects.
// --------------------------------------------------------------------------
export class MockUsbDevice {
  constructor({ channels = {}, clock = 36000000, usbLatency = 0, pump } = {}) {
    this.chan = channels;                        // {0: MockBus, 1: MockBus, ...}
    this.clock = clock;
    this.usbLatency = usbLatency;
    this.pump = pump ?? Object.values(channels)[0]?.pump ?? new Pump();
    this.inq = []; this.inw = [];
    this.started = new Set();
    this.timing = {};                            // channel -> last BITTIMING written
    this.gone = false;
    this.vendorId = 0x1d50; this.productId = 0x606f;
    this.manufacturerName = 'mock'; this.productName = 'budgetcan gs_usb';
    this.serialNumber = 'MOCK0001';
    this.sinks = {};
    for (const [c, bus] of Object.entries(channels)) {
      const ch = +c;
      this.sinks[ch] = bus.add({ rx: (id, data) => this.up(ch, id, data) });
    }
  }
  get channels() { return Object.keys(this.chan).length; }

  async controlTransferOut(s, d) {
    this.check();
    const v = new Uint32Array(d);
    if (s.request === 1) this.timing[s.value] = [...v];
    if (s.request === 2) { v[0] ? this.started.add(s.value) : this.started.delete(s.value); }
    return { status: 'ok' };
  }
  async controlTransferIn(s, n) {
    this.check();
    const v = new DataView(new ArrayBuffer(n));
    if (s.request === 4) {                       // BT_CONST, the bench adapter's limits
      v.setUint32(0, 0x0f, true); v.setUint32(4, this.clock, true);
      v.setUint32(8, 1, true); v.setUint32(12, 16, true);
      v.setUint32(16, 1, true); v.setUint32(20, 8, true);
      v.setUint32(24, 4, true); v.setUint32(28, 1, true);
      v.setUint32(32, 1024, true); v.setUint32(36, 1, true);
    }
    if (s.request === 5) v.setUint8(3, this.channels - 1);       // DEVICE_CONFIG.icount
    return { status: 'ok', data: v };
  }
  check() { if (this.gone) throw new Error('The device was disconnected.'); }

  deliver(buf) {
    const go = () => {
      const w = this.inw.shift();
      const m = { status: 'ok', data: new DataView(buf) };
      w ? w.res(m) : this.inq.push(m);
    };
    if (this.usbLatency) this.pump.at(now() + this.usbLatency, go); else go();
  }
  frame(echo, id, data, channel) {
    const b = new ArrayBuffer(20), v = new DataView(b);
    v.setUint32(0, echo, true); v.setUint32(4, id, true);
    v.setUint8(8, data.length); v.setUint8(9, channel);
    new Uint8Array(b, 12, 8).set(Uint8Array.from(data).subarray(0, 8));
    return b;
  }
  up(channel, id, data) { this.deliver(this.frame(0xffffffff, id, data, channel)); }
  /** Inject a CAN error frame on `channel` (counted, never delivered as data). */
  error(channel) { this.deliver(this.frame(0xffffffff, 0x20000004, [0, 0, 0, 0, 0, 0, 0, 0], channel)); }

  transferIn() {
    if (this.gone) return Promise.reject(new Error('The device was disconnected.'));
    if (this.inq.length) return Promise.resolve(this.inq.shift());
    return new Promise((res, rej) => this.inw.push({ res, rej }));
  }
  async transferOut(ep, buf) {
    this.check();
    const v = new DataView(buf.slice(0));
    const echo = v.getUint32(0, true), id = v.getUint32(4, true);
    const dlc = v.getUint8(8), channel = v.getUint8(9);
    const data = new Uint8Array(buf.slice(12, 12 + dlc));
    if (!this.started.has(channel)) return { status: 'ok' };     // channel stopped: frame is dropped
    const bus = this.chan[channel];
    const t = bus.tx(id, data, this.sinks[channel]);
    this.pump.at(t, () => this.deliver(this.frame(echo, id, data, channel)));   // TX echo
    return { status: 'ok' };
  }
  /** Pull the plug: every pending and future transfer fails. */
  unplug() {
    this.gone = true;
    const err = new Error('The device was disconnected.');
    for (const w of this.inw.splice(0)) w.rej(err);
  }
  async open() {} async close() {} async selectConfiguration() {}
  async claimInterface() {} async releaseInterface() {} async clearHalt() {}
}

// --------------------------------------------------------------------------
// Fake STN chip (ELS27 / OBDLink) behind a fake Web Serial port.
// Reproduces the behaviour the driver depends on:
//   bare CR repeats the last command, '?' for an unknown command and for
//   t: > 32767, DATA> prompt for l:<n>, no DTR/RTS needed, and garbage when
//   the host opens the port at the wrong baud rate.
// --------------------------------------------------------------------------
export class FakeStn {
  // unknown: command prefixes this firmware answers with '?' (older STN builds)
  constructor({ bus, baud = 500000, chip = 'STN1170 v5.10.1', elm = 'ELM327 v1.4b', maxMessage = 2046,
    unknown = [] } = {}) {
    Object.assign(this, { bus, baud, chip, elm, maxMessage, unknown });
    this.out = [];                               // bytes waiting for the host
    this.line = '';
    this.last = '';
    this.echo = false;
    this.headers = true;
    this.spaces = false;
    this.tx = 0x726; this.rxFilter = null;
    this.proto = null;
    this.fcPair = null;
    this.segTx = false; this.segRx = false;
    this.fcTimeouts = null;
    this.filtersCleared = false;                 // set by STFAC: segmentation then breaks
    this.listening = null;
    this.dataWant = 0;
    this.commands = [];
    this.asm = null;
    this.sink = { rx: (id, d) => this.onFrame(id, d) };
  }

  attach() { this.bus.add(this.sink); return this; }
  detach() { this.bus.remove(this.sink); }

  emit(s) { this.port?.push(s); }
  // Lines end with CR; the prompt is the bare '>' that follows.
  prompt() { this.emit('>'); }
  say(s) { this.emit(`${s}\r`); }
  ok() { this.say('OK'); this.prompt(); }
  huh() { this.say('?'); this.prompt(); }

  /** Characters from the host. */
  input(s) {
    for (const ch of s) {
      if (ch === '\r' || ch === '\n') {
        const cmd = this.line.trim();
        this.line = '';
        if (this.dataWant) { this.payload(cmd); continue; }
        if (!cmd) { this.run(this.last); continue; }   // bare CR repeats the last command
        this.last = cmd;
        this.run(cmd);
        continue;
      }
      if (this.listening) {                            // any character stops monitoring
        this.stopListening();
        continue;
      }
      this.line += ch;
    }
  }

  run(cmd) {
    this.commands.push(cmd);
    const c = cmd.replace(/\s+/g, '').toUpperCase();
    if (this.badBaud) { this.emit('\x00\xff\x13\x7f'); return; }
    if (this.unknown.some(u => c.startsWith(u))) return this.huh();
    if (c === 'AT') return this.ok();
    if (c === 'ATI') { this.say(this.elm); return this.prompt(); }
    if (c === 'ATZ') { this.reset(); this.say(this.elm); return this.prompt(); }
    if (c === 'STI') { this.say(this.chip); return this.prompt(); }
    if (c === 'ATRV') { this.say('13.9V'); return this.prompt(); }
    if (c === 'ATE0') { this.echo = false; return this.ok(); }
    if (c === 'ATS0') { this.spaces = false; return this.ok(); }
    if (c === 'ATH1') { this.headers = true; return this.ok(); }
    if (c === 'ATAL' || c === 'ATAT0') return this.ok();
    if (c === 'STFAC') { this.filtersCleared = true; return this.ok(); }
    if (/^STP(33|53)$/.test(c)) { this.proto = c; return this.ok(); }
    if (/^ATSH[0-9A-F]{3}$/.test(c)) { this.tx = parseInt(c.slice(4), 16); return this.ok(); }
    if (/^ATCRA[0-9A-F]{3}$/.test(c)) { this.rxFilter = parseInt(c.slice(5), 16); return this.ok(); }
    if (/^STCSEGR1$/.test(c)) { this.segRx = true; return this.ok(); }
    if (/^STCSEGT1$/.test(c)) { this.segTx = true; return this.ok(); }
    if (c === 'STCFCPC') { this.fcPair = null; return this.ok(); }
    if (/^STCFCPA[0-9A-F]{3},[0-9A-F]{3}$/.test(c)) { this.fcPair = c.slice(7); return this.ok(); }
    if (/^STCTOR\d+,\d+$/.test(c)) { this.fcTimeouts = c.slice(6); return this.ok(); }
    if (/^STM/.test(c)) return this.huh();             // not used by the driver
    if (c.startsWith('STPX')) return this.stpx(cmd);
    return this.huh();
  }

  reset() {
    this.proto = null; this.rxFilter = null; this.fcPair = null;
    this.segTx = this.segRx = false; this.fcTimeouts = null; this.filtersCleared = false;
  }

  stpx(cmd) {
    const o = {};
    for (const part of cmd.slice(4).split(',')) {
      const m = /^\s*([hdltrx]):(.*)$/i.exec(part);
      if (m) o[m[1].toLowerCase()] = m[2].trim();
    }
    if (o.t !== undefined && (!/^\d+$/.test(o.t) || +o.t > 32767)) return this.huh();
    if (o.d === undefined && o.l === undefined) return this.huh();
    this.wait = o.t === undefined ? 5000 : +o.t;
    this.rcount = o.r === undefined ? Infinity : +o.r;
    this.header = o.h !== undefined ? parseInt(o.h, 16) : this.tx;
    if (o.l !== undefined) {
      const n = +o.l;
      if (n > this.maxMessage) { this.say('OUT OF MEMORY'); return this.prompt(); }
      this.dataWant = n;
      this.emit('\rDATA>');
      return;
    }
    this.transmit(bytes(o.d.toUpperCase()));
  }

  payload(text) {
    const want = this.dataWant;
    this.dataWant = 0;
    const h = text.replace(/\s+/g, '').toUpperCase();
    if (h.length !== want * 2 || !/^[0-9A-F]*$/.test(h)) return this.huh();
    this.transmit(bytes(h));
  }

  transmit(p) {
    if (p.length > 7 && (!this.segTx || this.filtersCleared)) {
      // STFAC removed the flow-control filters: the chip cannot segment any more.
      this.say('CAN ERROR'); return this.prompt();
    }
    // The chip listens from the moment it sends, so arm first, then transmit.
    const quiet = this.rcount === 0;
    this.listening = quiet ? null : true;
    if (p.length <= 7) this.bus.tx(this.header, [p.length, ...p], this.sink);
    else {
      this.pendingTx = p;
      this.bus.tx(this.header, [0x10 | (p.length >> 8), p.length & 255, ...p.subarray(0, 6)], this.sink);
    }
    if (quiet) this.prompt();
  }

  onFrame(id, d) {
    if (this.pendingTx && (d[0] >> 4) === 3) {        // flow control for our own send
      const p = this.pendingTx; this.pendingTx = null;
      for (let o = 6, s = 1; o < p.length; o += 7, s = (s + 1) & 15) {
        this.bus.tx(this.header, [0x20 | s, ...p.subarray(o, o + 7)], this.sink);
      }
      return;
    }
    if (!this.listening) return;
    if (this.rxFilter !== null && id !== this.rxFilter) return;
    const t = d[0] >> 4;
    if (t === 0) return this.message(id, d.slice(1, 1 + (d[0] & 15)));
    if (t === 1) {
      this.asm = { id, n: ((d[0] & 15) << 8) | d[1], b: [...d.slice(2)], sn: 1 };
      this.bus.tx(this.header, [0x30, 0, 0], this.sink);        // the chip does flow control
      return;
    }
    if (t === 2 && this.asm) {
      this.asm.sn = (this.asm.sn + 1) & 15;
      this.asm.b.push(...d.slice(1));
      if (this.asm.b.length >= this.asm.n) {
        const m = Uint8Array.from(this.asm.b.slice(0, this.asm.n));
        const mid = this.asm.id; this.asm = null;
        this.message(mid, m);
      }
    }
  }

  message(id, p) {
    const head = this.headers ? id.toString(16).toUpperCase().padStart(3, '0') : '';
    this.say(head + hex(p));
    if (--this.rcount <= 0) { this.listening = null; this.prompt(); }
  }

  listen() {
    this.listening = true;
  }
  stopListening() {
    if (!this.listening) return;
    this.listening = null;
    this.say('STOPPED');
    this.prompt();
  }
}

/** Web Serial port surface. No DTR/RTS is ever needed; setSignals is counted. */
export class FakeSerialPort {
  constructor(stn) {
    this.stn = stn;
    stn.port = this;
    this.signalCalls = 0;
    this.opened = false;
    this._readable = null;
    this.gone = false;
  }
  async open({ baudRate }) {
    if (this.opened) throw new Error('the port is already open');
    if (this.gone) throw new Error('the device has been lost');
    this.opened = true;
    this.stn.badBaud = baudRate !== this.stn.baud;
    this.stn.line = '';
    this._readable = new ReadableStream({ start: c => { this.ctl = c; } });
    this.writable = new WritableStream({
      write: chunk => { this.stn.input(new TextDecoder('latin1').decode(chunk)); },
    });
    for (const s of this.stn.out.splice(0)) this.push(s);
  }
  get readable() { return this._readable; }
  push(s) {
    if (!this.opened || !this.ctl) { this.stn.out.push(s); return; }
    try { this.ctl.enqueue(new TextEncoder().encode(s)); } catch { /* cancelled */ }
  }
  async close() {
    this.opened = false;
    try { this.ctl?.close(); } catch { /* already closed */ }
    this.ctl = null;
    this._readable = null;
    this.writable = null;
  }
  async setSignals() { this.signalCalls++; }
  /** Unplug: the stream errors and port.readable goes away, as in Chrome. */
  unplug() {
    this.gone = true;
    try { this.ctl?.error(new Error('The device has been lost.')); } catch { /* ignore */ }
    this.ctl = null;
    this._readable = null;
  }
}

// --------------------------------------------------------------------------
// The bench fleet the page's mock adapter offers.
// Invented serials and VIN; no data from a real car.
// --------------------------------------------------------------------------
export function benchFleet({ pump = new Pump(), keyFor = null } = {}) {
  const buses = {
    'HS-CAN': new MockBus({ name: 'HS-CAN', bitrate: 500000, pump }),
    'MS-CAN': new MockBus({ name: 'MS-CAN', bitrate: 125000, pump }),
    'I-CAN': new MockBus({ name: 'I-CAN', bitrate: 500000, pump }),
  };
  const ccc = new Uint8Array(512);
  ccc.set(ascii('MOCK-CCC'), 0);
  for (let i = 16; i < 512; i++) ccc[i] = (i * 7) & 255;
  // A structurally valid CCC: block-4 length byte and the block-5 checksum
  // (defs.ccc_check), so the real planner accepts an image read from here.
  ccc[256] = 0xfc;
  let sum = 0;
  for (let i = 258; i < 512; i++) sum = (sum + ccc[i]) & 255;
  ccc[257] = sum;
  // The secrets are the ones ecu_db holds for these profiles, so the real
  // code unlocks the emulated modules with the real keygen.
  const ecus = {
    WACM: new MockEcu({
      name: 'WACM', txid: 0x725, rxid: 0x72d, bus: 'I-CAN', keyFor,
      dids: {
        F110: 'MOCK-14G585-AA', F111: 'NL1T-19G387-AA', F113: 'MOCK-A',
        F188: 'NL1T-14G585-AA', F124: 'MOCK-B', F190: 'WF0MOCKVIN000001',
        F18C: 'WACM-MOCK-0001', DE00: new Uint8Array([0x01]), DE01: new Uint8Array([0x00, 0x2a]),
      },
      // 27 03 on the real WACM is CGEA (16-byte seed, HMAC-SHA1), which this
      // mock does not implement: it stays a read-only module.
      writable: ['DE01'], levels: {}, secrets: {},
      dtcs: [[0xc11a87, 0x2f], [0xb10a49, 0x08]],
    }),
    BCM: new MockEcu({
      name: 'BCM', txid: 0x726, rxid: 0x72e, bus: 'HS-CAN', keyFor,
      dids: {
        F110: 'MOCK-14C023-AA', F111: 'DV6T-14B533-AB', F113: 'MOCK-C',
        F188: 'DV6T-14C023-BA', F124: 'MOCK-D', F190: 'WF0MOCKVIN000001',
        F18C: 'BCM-MOCK-0002', D12B: new Uint8Array([0x00, 0x00, 0x80, 0x00]),
        DE10: new Uint8Array([0x00, 0x2a]), DE02: new Uint8Array([0x01]),
      },
      writable: ['D12B', 'DE10', 'DE02'],
      levels: { 1: '1F7C69', 3: 'AABBCC' },
      secrets: { 1: '16C0BF803D', 3: 'CD0D52F64D' },      // ecu_db, F111 DV6T
      ccc: { addr: 0x8000, data: ccc }, eraseLen: 0x4000,
      dtcs: [[0x900a00, 0x2f]], maxBlock: 0x0c62,
    }),
    IPC: new MockEcu({
      name: 'IPC', txid: 0x720, rxid: 0x728, bus: 'MS-CAN', keyFor,
      dids: {
        F110: 'MOCK-10849-AA', F111: 'GJ5T-10849-CL', F113: 'MOCK-E',
        F188: 'GJ5T-14C026-AB', F124: 'MOCK-F', F190: 'WF0MOCKVIN000001',
        F18C: 'IPC-MOCK-0003',
      },
      levels: { 1: '0A0B0C', 3: '0D0E0F' },
      secrets: { 1: '621C067260', 3: '8408F57701' },      // ecu_db, catch-all rules
      eraseLen: 0x1000,
      dtcs: [[0xc10188, 0x08], [0xb1a001, 0x2f], [0x900a00, 0x09]],
      cfDelay: 0,
    }),
  };
  for (const e of Object.values(ecus)) e.attach(buses[e.bus]);
  return { pump, buses, ecus };
}
