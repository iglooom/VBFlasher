// ISO-TP through an STN-based serial adapter (ELS27, OBDLink) over Web Serial.
// The STN chip does segmentation and flow control itself; this side only moves hex text.
// Tested on an ELS27 v2.0 rev1.6 (STN1170, firmware 5.10.1) at 500000 baud.
//
// Never touch the FTDI CBUS pins on that board: requesting CBUS0 (its HS/MM relay)
// silenced the serial link until the adapter was replugged.
const BAUDS = [500000, 115200, 38400, 2000000, 1000000, 9600];
const PRESET = { 500000: 'STP33', 125000: 'STP53' };        // HS-CAN pins 6/14, MS-CAN pins 3/11
const ERRORS = /CAN ERROR|FC RX TIMEOUT|BUS ERROR|BUS BUSY|BUFFER FULL|OUT OF MEMORY|LV RESET|\?/;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const hex = p => [...p].map(b => b.toString(16).padStart(2, '0')).join('').toUpperCase();

export class StnSerial {
  constructor(port, note = () => {}) { Object.assign(this, { port, note, buf: '', wake: null, running: false }); }
  async open(baudRate) {
    await this.port.open({ baudRate, bufferSize: 65536 });
    this.running = true; this.buf = ''; this.writer = this.port.writable.getWriter(); this.loop = this.readLoop();
  }
  async close() {
    this.running = false;
    try { await this.reader?.cancel(); } catch { /* already gone */ }
    await this.loop; this.writer.releaseLock(); await this.port.close();
  }
  async readLoop() {
    const dec = new TextDecoder('latin1');
    while (this.running && this.port.readable) {
      this.reader = this.port.readable.getReader();
      try { for (;;) { const { value, done } = await this.reader.read(); if (done) break; this.buf += dec.decode(value); this.wake?.(); } }
      catch (e) { if (this.running) this.note(`serial: ${e.message}`); }         // framing/overrun: reopen the stream
      finally { this.reader.releaseLock(); }
    }
    if (this.running) this.onLost?.();
  }
  write(s) { return this.writer.write(new TextEncoder().encode(s)); }
  async prompt(ms) {                                          // text up to '>', or null
    const end = performance.now() + ms;
    for (;;) {
      const i = this.buf.indexOf('>');
      if (i >= 0) { const r = this.buf.slice(0, i); this.buf = this.buf.slice(i + 1); return r.replace(/\0/g, ''); }
      const left = end - performance.now(); if (left <= 0) return null;
      await new Promise(r => { const t = setTimeout(r, left); this.wake = () => { clearTimeout(t); r(); }; }); this.wake = null;
    }
  }
  async cmd(c, ms = 1000) {
    this.buf = ''; await this.write(c + '\r'); const r = await this.prompt(ms);
    if (r === null) throw new Error(`adapter did not answer ${c}`);
    return r.split('\r').map(x => x.trim()).filter(Boolean).join(' ');
  }
  async must(c) { const r = await this.cmd(c); if (!/OK$/.test(r)) throw new Error(`${c}: ${r || 'no reply'}`); }

  async start({ tx, rx, bitrate }) {
    const preset = PRESET[bitrate]; if (!preset) throw new Error(`no STN preset for ${bitrate}`);
    let id = null;
    for (const b of BAUDS) {
      await this.open(b);
      // Not a bare CR: that makes the chip REPEAT its last command. "AT" stops
      // anything still running and is answered at once.
      await this.write('AT\r'); await sleep(200);
      for (let i = 0; i < 2 && !/ELM327/.test(id ?? ''); i++) { try { id = await this.cmd('ATI', 500); } catch { id = null; } }
      if (/ELM327/.test(id ?? '')) { this.note(`adapter answers at ${b} baud`); break; }
      id = null; await this.close();
    }
    if (!id) throw new Error('no ELM/STN adapter answered at any baud rate; replug it and try again');
    await this.cmd('ATZ', 3000); await this.cmd('ATE0');
    const chip = await this.cmd('STI');
    if (!/^STN/.test(chip)) throw new Error(`not an STN chip (${chip}); a plain ELM327 cannot do segmented requests`);
    this.note(`${chip}, supply ${await this.cmd('ATRV')}`);
    const id3 = x => x.toString(16).toUpperCase().padStart(3, '0');
    // ATCRA keeps the default flow-control filters. STFAC would delete them.
    for (const c of ['ATS0', 'ATH1', 'ATAL', preset, `ATSH${id3(tx)}`, 'STCSEGR 1', 'STCSEGT 1', 'STCFCPC',
      `STCFCPA ${id3(tx)},${id3(rx)}`, 'ATAT0', 'STCTOR 1000,1000', `ATCRA${id3(rx)}`]) await this.must(c);
    this.tx = id3(tx); this.rxPrefix = id3(rx);
  }
  async stop() { try { await this.cmd('ATZ', 3000); } catch { /* unplugged */ } await this.close(); }
}

// Half-duplex: one STPX at a time, ended by the chip's '>' prompt.
//  - reads (3E/22/19) use r:1, so the chip returns to its prompt after one reply;
//  - everything else keeps listening, because a 0x78 "please wait" may come first,
//    and is stopped with a key press once the final reply is in (about 13 ms);
//  - long requests use l:<n>, wait for DATA>, then need a closing CR.
const MAX_REQUEST = 2046;                                     // STN11xx: 2 KB; STN21xx/22xx take 4 KB
export class StnIsoTp {
  constructor(stn) { Object.assign(this, { stn, q: [], w: null, busy: null }); }
  flush() { this.q.length = 0; }
  close() {}
  async send(p) {
    await this.busy;                                          // previous exchange must reach its prompt
    if (p.length > MAX_REQUEST) throw new Error(`${p.length}-byte request exceeds this adapter's ${MAX_REQUEST}`);
    const s = this.stn; s.buf = '';
    const quiet = p[0] === 0x3e && (p[1] & 0x80);             // suppressed reply: do not listen at all
    const one = p[0] === 0x3e || p[0] === 0x22 || p[0] === 0x19;
    const tail = quiet ? ',r:0' : one ? ',t:5000,r:1' : ',t:32000';
    if (p.length <= 64) await s.write(`STPX h:${s.tx},d:${hex(p)}${tail}\r`);
    else {
      await s.write(`STPX h:${s.tx},l:${p.length}${tail}\r`);
      const r = await s.prompt(1000);
      if (!r?.endsWith('DATA')) throw new Error(`adapter refused a ${p.length}-byte request: ${r?.trim() ?? 'no reply'}`);
      await s.write(hex(p) + '\r');
    }
    this.busy = this.collect(quiet || one);
  }
  take(line, single) {                                        // true once the final reply is in
    if (line.startsWith(this.stn.rxPrefix) && /^[0-9A-F]+$/.test(line)) {
      const m = Uint8Array.from(line.slice(3).match(/../g) ?? [], h => parseInt(h, 16));
      const pending = m[0] === 0x7f && m[2] === 0x78;
      if (pending && single) this.stn.note('module asked for more time on a read; its answer is lost');
      if (this.w) { const w = this.w; this.w = null; w(m); } else this.q.push(m);
      return !pending;
    }
    if (ERRORS.test(line)) this.stn.note(`adapter: ${line}`);
    return false;
  }
  async collect(single) {
    const s = this.stn, end = performance.now() + 90000; let stopped = false;
    for (;;) {
      const cr = s.buf.indexOf('\r'), gt = s.buf.indexOf('>');
      if (cr >= 0 && (gt < 0 || cr < gt)) {
        const line = s.buf.slice(0, cr).trim(); s.buf = s.buf.slice(cr + 1);
        if (line && this.take(line, single) && !single && !stopped) { stopped = true; await s.write(' '); }
        continue;
      }
      if (gt >= 0) { s.buf = s.buf.slice(gt + 1); return; }
      if (performance.now() > end || !s.running) { s.note('adapter stopped answering'); return; }
      await new Promise(r => { const t = setTimeout(r, 500); s.wake = () => { clearTimeout(t); r(); }; }); s.wake = null;
    }
  }
  recv(ms) {
    if (this.q.length) return Promise.resolve(this.q.shift());
    return new Promise(res => {
      const t = setTimeout(async () => { this.w = null; await this.stn.write(' '); await this.busy; res(undefined); }, ms);   // any key aborts STPX
      this.w = m => { clearTimeout(t); res(m); };
    });
  }
}
