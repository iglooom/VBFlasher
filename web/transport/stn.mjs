// ISO-TP through an STN-based serial adapter (ELS27, OBDLink) over Web Serial.
// The STN chip does segmentation and flow control itself; this side moves hex
// text. Measured on an ELS27 v2.0 rev1.6 (STN1170, firmware 5.10.1, FTDI) at
// 500000 baud against a bench WACM.
//
// Hardware-proven details that must not be "simplified":
//  - A bare carriage return REPEATS the last command. Probe with "AT" (which
//    also stops anything still running), then ATI.
//  - STFAC deletes the chip's flow-control filters and breaks segmentation.
//    Use ATCRA for the receive filter and STCFCPA for the FC pair.
//  - STCTOR 1000,1000: with the default FC timeout 1 of 1500 segmented
//    requests failed with FC RX TIMEOUT.
//  - STPX t: accepts at most 32767 ms.
//  - Requests longer than the UART buffer go as l:<n>, then DATA>, then hex,
//    then a closing CR.
//  - A read sent with r:1 ends at the chip's prompt when the module answers
//    7F xx 78, which would lose the real answer. See StnIsoTp.exchange.
//  - Never touch the FTDI CBUS pins of this board: requesting CBUS0 (its
//    HS/MM relay) silenced the serial link until the adapter was replugged.
import { after } from './clock.mjs';

const BAUDS = [500000, 115200, 38400, 2000000, 1000000, 9600];
export const STN_BUSES = {
  'HS-CAN': { preset: 'STP33', bitrate: 500000, pins: 'pins 6/14' },
  'MS-CAN': { preset: 'STP53', bitrate: 125000, pins: 'pins 3/11' },
};
const ERRORS = /CAN ERROR|FC RX TIMEOUT|BUS ERROR|BUS BUSY|BUFFER FULL|OUT OF MEMORY|LV RESET|STOPPED|UNABLE TO CONNECT|NO DATA/;
const READ_SERVICES = new Set([0x3e, 0x22, 0x19]);     // idempotent: safe to repeat
const T_MAX = 32767;
const INLINE = 64;                                     // longer requests use the l:/DATA> path

const hex = p => [...p].map(b => b.toString(16).padStart(2, '0')).join('').toUpperCase();
const id3 = x => x.toString(16).toUpperCase().padStart(3, '0');
const sleep = ms => new Promise(r => { const t = setTimeout(r, ms); t?.unref?.(); });
const ECOMM = m => new Error(`ECOMM: ${m}`);

export class StnSerial {
  constructor(port, note = () => {}) {
    Object.assign(this, { port, note, buf: '', running: false, lost: false });
    this.waiters = new Set();        // everybody waiting for more serial data
    this.exchange = null;            // the STPX conversation currently in flight
    this.maxRequest = 2046;                            // STN11xx; 4094 on STN21xx/22xx
    this.bus = null;
  }

  async open(baudRate) {
    await this.port.open({ baudRate, bufferSize: 65536 });
    this.baudRate = baudRate;
    this.running = true;
    this.buf = '';
    this.writer = this.port.writable.getWriter();
    this.loop = this.readLoop();
  }

  async close() {
    this.running = false;
    try { await this.reader?.cancel(); } catch { /* already gone */ }
    try { await this.loop; } catch { /* reported by readLoop */ }
    try { this.writer?.releaseLock(); } catch { /* stream already torn down */ }
    try { await this.port.close(); } catch { /* unplugged */ }
  }

  async readLoop() {
    const dec = new TextDecoder('latin1');
    while (this.running && this.port.readable) {
      this.reader = this.port.readable.getReader();
      try {
        for (;;) {
          const { value, done } = await this.reader.read();
          if (done) break;
          this.buf += dec.decode(value);
          this.notify();
        }
      } catch (e) {
        if (this.running) this.note(`serial: ${e.message}`);   // framing/overrun: reopen the stream
      } finally {
        try { this.reader.releaseLock(); } catch { /* cancelled */ }
      }
    }
    if (this.running) this.die('the serial port closed');
  }

  /** Adapter gone. Settles everybody waiting and fires onLost exactly once. */
  die(why) {
    this.running = false;
    this.notify();
    if (this.lost) return;
    this.lost = true;
    this.onLost?.(why);
  }

  notify() { for (const w of [...this.waiters]) w(); }

  /** Resolve when more serial data arrives, or after `ms`. */
  wait(ms) {
    return new Promise(res => {
      const w = () => { clearTimeout(t); this.waiters.delete(w); res(); };
      const t = setTimeout(w, ms);
      t?.unref?.();
      this.waiters.add(w);
    });
  }

  write(s) {
    if (!this.running) return Promise.reject(ECOMM('the adapter is gone'));
    return this.writer.write(new TextEncoder().encode(s))
      .catch(e => { this.die(e.message); throw ECOMM(e.message); });
  }

  /** Text up to the chip's '>' prompt, or null on timeout / loss. */
  async prompt(ms) {
    const end = Date.now() + ms;
    for (;;) {
      const i = this.buf.indexOf('>');
      if (i >= 0) {
        const r = this.buf.slice(0, i);
        this.buf = this.buf.slice(i + 1);
        return r.replace(/\0/g, '');
      }
      if (!this.running) return null;
      const left = end - Date.now();
      if (left <= 0) return null;
      await this.wait(left);
    }
  }

  async cmd(c, ms = 1000) {
    // An STPX conversation owns the receive buffer until the chip prompts
    // again; a command sent into it would steal the exchange's lines.
    if (this.exchange) await this.exchange.catch(() => {});
    this.buf = '';
    await this.write(c + '\r');
    const r = await this.prompt(ms);
    if (r === null) throw ECOMM(`adapter did not answer ${c}`);
    return r.split('\r').map(x => x.trim()).filter(Boolean).join(' ');
  }

  async must(c) {
    const r = await this.cmd(c);
    if (!/OK$/.test(r)) throw new Error(`${c}: ${r || 'no reply'}`);
  }

  /** Find the adapter's baud rate and identify the chip. Leaves it at ATE0. */
  async probe() {
    let id = null;
    for (const b of BAUDS) {
      await this.open(b);
      // Not a bare CR: that makes the chip REPEAT its last command. "AT" stops
      // anything still running and is answered at once.
      try { await this.write('AT\r'); } catch { await this.close(); continue; }
      await sleep(200);
      for (let i = 0; i < 2 && !/ELM327/.test(id ?? ''); i++) {
        try { id = await this.cmd('ATI', 500); } catch { id = null; }
      }
      if (/ELM327/.test(id ?? '')) { this.note(`adapter answers at ${b} baud`); break; }
      id = null;
      await this.close();
    }
    if (!id) throw new Error('no ELM/STN adapter answered at any baud rate; close other programs using the port, then replug it');
    await this.cmd('ATZ', 3000);
    await this.cmd('ATE0');
    const chip = await this.cmd('STI');
    const m = /^STN(\d{2})/.exec(chip);
    if (!m) {
      throw new Error(`not an STN chip (${chip || 'no STI reply'}); a plain ELM327 cannot send segmented requests, `
        + 'so this app refuses it. Use an OBDLink EX/MX+ or an ELS27.');
    }
    this.chip = chip;
    this.maxRequest = m[1] === '11' ? 2046 : 4094;     // STN11xx 2 KB, STN21xx/22xx 4 KB
    this.volts = await this.cmd('ATRV').catch(() => '');
    this.note(`${chip}, supply ${this.volts}, max request ${this.maxRequest} B`);
    for (const c of ['ATS0', 'ATH1', 'ATAL', 'ATAT0', 'STCSEGR 1', 'STCSEGT 1',
      'STCFCPC']) await this.must(c);
    // Longer FC/CF timeouts only make rare FC RX TIMEOUTs rarer. Older
    // firmware (an ELS27 with STN2120 v4.1.1) answers "?" and is still usable.
    const tor = await this.cmd('STCTOR 1000,1000');
    if (!/OK$/.test(tor)) {
      this.note(`${chip} has no STCTOR (${tor || 'no reply'}); keeping the chip's flow-control timeouts, `
        + 'so a long request may occasionally fail with FC RX TIMEOUT');
    }
    return chip;
  }

  /**
   * Point the chip at one module on one bus. No reopen: switching bus or
   * module only rewrites the protocol preset, header and filters.
   */
  async configure(bus, tx, rx) {
    await this.setBus(bus);
    if (this.tx !== id3(tx) || this.rxPrefix !== id3(rx)) {
      // ATCRA keeps the default flow-control filters; STFAC would delete them.
      await this.must(`ATSH${id3(tx)}`);
      await this.must(`STCFCPA ${id3(tx)},${id3(rx)}`);
      await this.must(`ATCRA${id3(rx)}`);
      this.tx = id3(tx);
      this.rxPrefix = id3(rx);
    }
  }

  async setBus(bus) {
    const b = STN_BUSES[bus];
    if (!b) throw new Error(`this adapter cannot reach ${bus}`);
    if (this.bus === bus) return;
    await this.must(b.preset);
    this.bus = bus;
    this.note(`CAN at ${b.bitrate / 1000} kbit/s on ${bus} ${b.pins}`);
  }

  async stop() {
    try { await this.cmd('ATZ', 3000); } catch { /* unplugged */ }
    await this.close();
  }
}

/**
 * Half-duplex: one STPX at a time, ended by the chip's '>' prompt.
 *  - 3E with the suppress bit: r:0, the chip does not listen at all;
 *  - reads (3E/22/19): r:1, the chip returns to its prompt after one reply;
 *  - everything else: no r:, so a 0x78 "please wait" is seen and the chip
 *    keeps listening; stopped with a space once the final reply is in
 *    (about 13 ms, overlapped with the caller's next step);
 *  - a read that answers 7F xx 78 under r:1 would lose its real answer, so the
 *    service is marked slow and the request is sent again on the listening
 *    path. Only 3E/22/19 are ever repeated, which is why the guard's default
 *    allow list is exactly those three.
 */
export class StnIsoTp {
  constructor(stn, { note } = {}) {
    this.stn = stn;
    this.note = note ?? (t => stn.note(t));
    this.q = [];
    this.w = null;
    this.busy = null;
    this.slow = new Set();
    this.closed = false;
    this.listening = false;
  }

  flush() { this.q.length = 0; }

  close() {
    this.closed = true;
    const w = this.w;
    if (w) { this.w = null; w(undefined); }
  }

  /** Wait for the previous exchange to reach the chip's prompt. */
  settle() { return this.busy ?? Promise.resolve(); }

  push(m) {
    const w = this.w;
    if (w) { this.w = null; w(m); } else this.q.push(m);
  }

  mode(p) {
    if (p[0] === 0x3e && (p[1] & 0x80)) return 'quiet';
    if (READ_SERVICES.has(p[0]) && !this.slow.has(p[0])) return 'fast';
    return 'listen';
  }

  async write(p, mode) {
    const s = this.stn;
    s.buf = '';
    const tail = mode === 'quiet' ? ',r:0'
      : mode === 'fast' ? `,t:5000,r:1` : `,t:${T_MAX}`;
    if (p.length <= INLINE) {
      await s.write(`STPX h:${s.tx},d:${hex(p)}${tail}\r`);
      return;
    }
    await s.write(`STPX h:${s.tx},l:${p.length}${tail}\r`);
    const r = await s.prompt(2000);
    if (!r || !r.trim().endsWith('DATA')) {
      throw ECOMM(`the adapter refused a ${p.length}-byte request: ${r?.trim() || 'no reply'}`);
    }
    await s.write(hex(p) + '\r');
  }

  async send(p) {
    await this.settle();
    p = Uint8Array.from(p);
    if (this.closed) throw ECOMM('conversation closed');
    if (!p.length) throw new Error('empty request');
    if (p.length > this.stn.maxRequest) {
      throw new Error(`${p.length}-byte request exceeds this adapter's ${this.stn.maxRequest}-byte limit`);
    }
    const mode = this.mode(p);
    await this.write(p, mode);                   // rejects (ECOMM) if the chip refuses it
    this.listening = mode !== 'quiet';
    // Collecting runs on in the background so the caller can decode the reply
    // while the chip walks back to its prompt. Until it does, the conversation
    // owns the receive buffer, so StnSerial.cmd waits for it.
    this.busy = this.exchange(p, mode).catch(e => { this.note(`adapter: ${e.message}`); });
    this.stn.exchange = this.busy;
    this.busy.then(() => { if (this.stn.exchange === this.busy) this.stn.exchange = null; });
  }

  async exchange(p, mode) {
    const retry = await this.collect(mode);
    this.listening = false;
    if (!retry) return;
    this.slow.add(p[0]);
    this.note(`module asked for more time on ${hex(p.subarray(0, 1))}; repeating the read on the listening path`);
    await this.write(p, 'listen');
    this.listening = true;
    await this.collect('listen');
    this.listening = false;
  }

  /**
   * Read lines until the chip's prompt. Returns true when a read answered
   * 7F xx 78 under r:1 and has to be repeated.
   */
  async collect(mode) {
    const s = this.stn;
    const end = Date.now() + 90000;             // erase can hold the bus with 0x78 for a minute
    let stopped = mode !== 'listen', retry = false;
    for (;;) {
      const cr = s.buf.indexOf('\r'), gt = s.buf.indexOf('>');
      if (cr >= 0 && (gt < 0 || cr < gt)) {
        const line = s.buf.slice(0, cr).trim();
        s.buf = s.buf.slice(cr + 1);
        if (!line) continue;
        if (!line.startsWith(s.rxPrefix) || !/^[0-9A-F]+$/.test(line)) {
          if (ERRORS.test(line)) this.note(`adapter: ${line}`);
          else if (line === '?') this.note('the adapter rejected the request (?)');
          continue;
        }
        if (stopped && mode === 'listen') continue;   // after the stop character: not ours
        const m = Uint8Array.from(line.slice(3).match(/../g) ?? [], h => parseInt(h, 16));
        const pending = m[0] === 0x7f && m[2] === 0x78;
        if (pending && mode === 'fast') { retry = true; continue; }   // swallow: see exchange()
        this.push(m);
        if (!pending && !stopped) { stopped = true; await s.write(' '); }
        continue;
      }
      if (gt >= 0) { s.buf = s.buf.slice(gt + 1); return retry; }
      if (Date.now() > end || !s.running) {
        this.note('the adapter stopped answering');
        return false;
      }
      await s.wait(200);
    }
  }

  recv(ms) {
    if (this.q.length) return Promise.resolve(this.q.shift());
    if (this.closed || !this.stn.running) return Promise.resolve(undefined);
    return new Promise(res => {
      const cancel = after(ms, async () => {
        this.w = null;
        if (this.listening) {
          try { await this.stn.write(' '); } catch { /* gone */ }   // any character aborts STPX
          await this.settle();
        }
        res(undefined);
      });
      this.w = m => { cancel(); res(m); };
    });
  }
}
