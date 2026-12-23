// Everything the bench page sends to a module goes through here.
// Normally read-only. `armSbl` opens exactly one extra path: unlock, load ONE known
// SBL into RAM, start it, reset. Erase (31 01 FF00) and any other address stay blocked.
const READ = new Set([0x3e, 0x22, 0x19]);                     // testerPresent, readDID, readDTC
const u32 = (p, o) => ((p[o] << 24) | (p[o + 1] << 16) | (p[o + 2] << 8) | p[o + 3]) >>> 0;
const hx = p => [...p.slice(0, 12)].map(b => b.toString(16).padStart(2, '0')).join('');
let sbl = null;                                               // { call, blocks: [{start, length}] }
export const armSbl = s => { sbl = s; };
export const disarm = () => { sbl = null; };

export function permitted(p) {
  if (READ.has(p[0])) return true;
  if (!sbl) return false;
  switch (p[0]) {
    case 0x10: return p.length === 2 && p[1] === 0x02;
    case 0x27: return p[1] === 0x01 || p[1] === 0x02;
    case 0x34: return p.length === 11 && p[2] === 0x44 && sbl.blocks.some(b => b.start === u32(p, 3) && b.length === u32(p, 7));
    case 0x36: return p.length > 2;
    case 0x37: return p.length === 1;
    case 0x31: return p.length === 8 && p[1] === 0x01 && p[2] === 0x03 && p[3] === 0x01 && u32(p, 4) === sbl.call;
    case 0x11: return p.length === 2 && p[1] === 0x01;
    default: return false;
  }
}
export const guarded = t => ({
  async send(p) {
    p = Uint8Array.from(p);
    if (!permitted(p)) throw new Error(`blocked by the page: ${hx(p)}`);
    return t.send(p);
  },
  recv: ms => t.recv(ms), flush: () => t.flush(), close: () => t.close(),
});
