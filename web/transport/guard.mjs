// Every request the app sends to a module passes through here, byte by byte.
//
// Default: read-only (3E testerPresent, 22 readDataByIdentifier, 19 readDTC).
// An operation that needs more opens a grant from ../worker/grants.mjs for
// exactly the arguments the user confirmed, and closes it in a finally block.
// Nothing here ever trusts Python: the grant is built in JavaScript from the
// page's own confirmed values.
const READ = new Set([0x3e, 0x22, 0x19]);
const u32 = (p, o) => ((p[o] << 24) | (p[o + 1] << 16) | (p[o + 2] << 8) | p[o + 3]) >>> 0;
const hex = p => [...p].map(b => b.toString(16).padStart(2, '0')).join('').toUpperCase();

export class BlockedError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BlockedError';
    this.code = 'blocked';
  }
}

/**
 * A grant is plain data so it can be unit-tested and logged:
 *   sessions  Set of allowed 10 <sub>
 *   levels    Set of allowed 27 <sub> (seed and sendKey)
 *   exact     Set of whole requests as upper-case hex: 2E/14/11/31/35
 *   downloads [{start, length}] allowed for 34; opens 36/37 for that length
 *   broadcast Set of "<id3>:<hex>" allowed as functional frames
 */
export const emptyGrant = () => ({
  op: '', sessions: new Set(), levels: new Set(), exact: new Set(),
  downloads: [], broadcast: new Set(),
});

export class Guard {
  constructor({ note = () => {} } = {}) {
    this.note = note;
    this.grant = null;
    this.remaining = 0;          // bytes still allowed by the last permitted 34
    this.upload = false;         // a 35 RequestUpload is open (36 carries no data)
    this.transfer = false;       // a 34 or 35 is open at all
    this.blocked = 0;
  }

  open(grant) {
    if (!grant) return null;
    this.grant = grant;
    this.reset();
    return grant;
  }

  reset() {
    this.remaining = 0;
    this.upload = false;
    this.transfer = false;
  }

  close() {
    this.grant = null;
    this.reset();
  }

  refuse(p, why) {
    this.blocked++;
    const e = new BlockedError(
      `the send guard refused ${hex(p.subarray(0, 8))}${p.length > 8 ? '...' : ''}: ${why}. `
      + 'Nothing was sent to the module.');
    this.note(e.message);
    throw e;
  }

  /** Throws BlockedError unless this exact request is allowed right now. */
  check(p) {
    p = Uint8Array.from(p);
    if (!p.length) this.refuse(p, 'empty request');
    const sid = p[0];
    if (sid === 0x3e) return;                                  // testerPresent, always
    if (READ.has(sid)) return;
    const g = this.grant;
    if (!g) this.refuse(p, `service ${hex(p.subarray(0, 1))} needs an operation that opens it`);
    const h = hex(p);
    switch (sid) {
      case 0x10:
        if (p.length === 2 && g.sessions.has(p[1])) return;
        return this.refuse(p, `session ${hex(p.subarray(1, 2))} is not part of ${g.op}`);
      case 0x27:
        // odd sub-function = requestSeed (2 bytes), even = sendKey (seed-dependent)
        if (p.length >= 2 && g.levels.has(p[1]) && (p[1] & 1 ? p.length === 2 : p.length > 2)) return;
        return this.refuse(p, `security level ${hex(p.subarray(1, 2))} is not part of ${g.op}`);
      case 0x34: {
        if (p.length === 11 && p[2] === 0x44) {
          const start = u32(p, 3), length = u32(p, 7);
          if (g.downloads.some(b => b.start === start && b.length === length)) {
            this.reset();
            this.remaining = length;                           // bounds the following 36s
            this.transfer = true;
            return;
          }
          return this.refuse(p, `download of 0x${length.toString(16)} B at 0x${start.toString(16)} `
            + 'is not in the confirmed plan');
        }
        return this.refuse(p, 'only a 4-byte address and length download (34 xx 44) is allowed');
      }
      case 0x35: {
        if (g.exact.has(h)) {                                  // exactly one region, see grants.mjs
          this.reset();
          this.upload = true;
          this.transfer = true;
          return;
        }
        return this.refuse(p, `this upload is not the one ${g.op} confirmed`);
      }
      case 0x36: {
        if (!this.transfer) return this.refuse(p, 'no transfer is open');
        if (this.upload) {                                     // reading: 36 <blockSequenceCounter>
          if (p.length !== 2) return this.refuse(p, 'an upload transferData carries no data');
          return;
        }
        if (p.length < 3) return this.refuse(p, 'empty transferData');
        const n = p.length - 2;
        if (n > this.remaining) {
          return this.refuse(p, `${n} B would exceed the ${this.remaining} B still announced by 34`);
        }
        this.remaining -= n;
        return;
      }
      case 0x37:
        if (p.length === 1 && this.transfer) { this.reset(); return; }
        return this.refuse(p, 'transferExit outside a transfer');
      default:
        if (g.exact.has(h)) return;
        return this.refuse(p, `not one of the ${g.exact.size} request(s) ${g.op} confirmed`);
    }
  }

  checkBroadcast(id, bytes) {
    const p = Uint8Array.from(bytes);
    if (p[0] === 0x3e) return;                                 // broadcast testerPresent
    const key = `${id.toString(16).toUpperCase().padStart(3, '0')}:${hex(p)}`;
    if (this.grant?.broadcast.has(key)) return;
    this.refuse(p, `broadcast ${key} is not allowed`);
  }

  /** Wrap one ISO-TP conversation. Everything else about it is untouched. */
  wrap(t) {
    const g = this;
    return {
      async send(p) { g.check(p); return t.send(p); },
      recv: ms => t.recv(ms),
      flush: () => t.flush(),
      close: () => t.close(),
    };
  }
}
