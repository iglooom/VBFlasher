// ISO-TP (ISO 15765-2) over a raw CAN channel, classic 11-bit addressing.
//
// Used by the gs_usb and mock backends. The STN backend does segmentation in
// the chip and has its own file. Frame timing stays here, in JavaScript, so it
// never depends on when Pyodide gets scheduled.
//
// A failed send rejects with an Error whose message contains ECOMM: the Python
// shim turns that into OSError(errno.ECOMM), which is what the CLI already
// handles. recv() resolves `undefined` on timeout, never null (Pyodide maps
// null to jsnull, not None).
import { after, sleep } from './clock.mjs';

export const MAX_ISOTP = 4095;                 // 12-bit length of a classic FF

const ECOMM = m => new Error(`ECOMM: ${m}`);

/** STmin byte -> milliseconds. 0xF1..0xF9 are 100..900 us: yield, do not sleep. */
const stMin = st => (st <= 0x7f ? st : (st >= 0xf1 && st <= 0xf9 ? 0 : 0));

export class IsoTp {
  /**
   * @param {{send:Function, add:Function, remove:Function}} link one CAN channel
   * @param {number} tx request CAN id
   * @param {number} rx response CAN id
   */
  constructor(link, tx, rx, { note = () => {}, padding = 0x00, fcTimeout = 1000 } = {}) {
    Object.assign(this, { link, tx, rx, note, padding, fcTimeout });
    this.q = [];                               // complete messages waiting for recv
    this.w = null;                             // a waiting recv
    this.asm = null;                           // reassembly of an incoming message
    this.fc = null;                            // a waiting flow control
    this.fcFail = null;
    this.closed = false;
    this.listener = (id, d) => { if (id === this.rx) this.onFrame(d); };
    link.add(this.listener);
  }

  close() {
    this.closed = true;
    this.link.remove(this.listener);
    this.fail(ECOMM('conversation closed'));
  }

  flush() { this.q.length = 0; this.asm = null; }

  /** The adapter went away: settle everything that is waiting. */
  fail(err) {
    this.fcFail?.(err);
    const w = this.w;
    if (w) { this.w = null; w(undefined); }
  }

  push(m) {
    const w = this.w;
    if (w) { this.w = null; w(m); } else this.q.push(m);
  }

  frame(bytes) {
    const f = new Uint8Array(8).fill(this.padding);
    f.set(bytes.slice(0, 8));
    return f;
  }

  onFrame(d) {
    switch (d[0] >> 4) {
      case 0: {                                // single frame
        const n = d[0] & 15;
        if (n) this.push(d.slice(1, 1 + n));
        return;
      }
      case 1: {                                // first frame -> clear to send
        this.asm = { n: ((d[0] & 15) << 8) | d[1], b: [...d.slice(2)], sn: 1 };
        this.link.send(this.tx, this.frame([0x30, 0, 0])).catch(() => {});
        return;
      }
      case 2: {                                // consecutive frame
        if (!this.asm) return;
        if ((d[0] & 15) !== this.asm.sn) {      // lost frame: drop the message
          this.note(`ISO-TP sequence error on ${this.rx.toString(16)}`);
          this.asm = null;
          return;
        }
        this.asm.sn = (this.asm.sn + 1) & 15;
        this.asm.b.push(...d.slice(1));
        if (this.asm.b.length >= this.asm.n) {
          const m = Uint8Array.from(this.asm.b.slice(0, this.asm.n));
          this.asm = null;
          this.push(m);
        }
        return;
      }
      case 3: this.fc?.(d); return;            // flow control
      default: return;
    }
  }

  armFc() {
    const p = new Promise((ok, bad) => {
      const cancel = after(this.fcTimeout, () => {
        this.fc = this.fcFail = null;
        bad(ECOMM('the module sent no flow control frame'));
      });
      this.fc = d => { cancel(); this.fc = this.fcFail = null; ok(d); };
      this.fcFail = e => { cancel(); this.fc = this.fcFail = null; bad(e); };
    });
    p.catch(() => {});                         // the awaiting send reports it; never unhandled
    return p;
  }

  async send(p) {
    // One segmented message at a time. In Pyodide a keepalive runs as another
    // cooperative task, and with the stock threading.RLock (one OS thread) it
    // used to land between a first frame and its consecutive frames, which
    // aborts the transfer. The transport refuses to interleave regardless.
    const prev = this.sending;
    let done;
    this.sending = new Promise(r => { done = r; });
    try {
      await prev;
      return await this.sendNow(p);
    } finally {
      done();
    }
  }

  async sendNow(p) {
    p = Uint8Array.from(p);
    if (this.closed) throw ECOMM('conversation closed');
    if (!p.length) throw new Error('empty request');
    if (p.length > MAX_ISOTP) {
      throw new Error(`${p.length}-byte request exceeds the ${MAX_ISOTP}-byte ISO-TP limit`);
    }
    if (p.length <= 7) {
      await this.link.send(this.tx, this.frame([p.length, ...p]), true);
      return;
    }
    let fc = this.armFc();                     // armed before the FF: the reply can be instant
    await this.link.send(this.tx, this.frame([0x10 | (p.length >> 8), p.length & 255, ...p.subarray(0, 6)]));
    let off = 6, sn = 1;
    while (off < p.length) {
      let f = await fc;
      while ((f[0] & 15) === 1) { fc = this.armFc(); f = await fc; }   // 0x31 wait
      if ((f[0] & 15) === 2) throw ECOMM('the module overflowed (flow control 0x32)');
      if ((f[0] & 15) !== 0) throw ECOMM(`unknown flow control 0x${f[0].toString(16)}`);
      const bs = f[1], st = stMin(f[2]);
      let left = bs || Infinity;
      while (off < p.length && left-- > 0) {
        const last = off + 7 >= p.length;
        if (!last && left <= 0) fc = this.armFc();   // this frame fills the block
        await this.link.send(this.tx, this.frame([0x20 | sn, ...p.subarray(off, off + 7)]), last);
        off += 7;
        sn = (sn + 1) & 15;
        if (st && off < p.length) await sleep(st);
      }
    }
  }

  recv(ms) {
    if (this.q.length) return Promise.resolve(this.q.shift());
    if (this.closed) return Promise.resolve(undefined);
    return new Promise(res => {
      const cancel = after(ms, () => { this.w = null; res(undefined); });
      this.w = m => { cancel(); res(m); };
    });
  }
}
