// What each operation is allowed to send, computed in JavaScript from the
// arguments the page confirmed. Never from anything Python says.
//
// The table is web-contract.md's "Guard and grants". A grant is opened for one
// operation and closed in a finally block, so between operations the transport
// is read-only again.
const hx = (v, bytes) => (v >>> 0).toString(16).toUpperCase().padStart(bytes * 2, '0');
const isInt = v => Number.isInteger(v);
const clean = h => String(h ?? '').replace(/[\s:]/g, '').toUpperCase();

const base = op => ({
  op, sessions: new Set(), levels: new Set(), exact: new Set(),
  downloads: [], broadcast: new Set(),
});

/** 10 01/03/<session> and 27 <level>/<level+1>, the shared read preamble. */
function preamble(g, args) {
  const s = args?.session, l = args?.level;
  if (!isInt(s) && !isInt(l)) return false;
  g.sessions.add(0x01).add(0x03);
  if (isInt(s)) g.sessions.add(s);
  if (isInt(l)) g.levels.add(l).add(l + 1);
  return true;
}

/** 2E <did> <exact bytes> for one confirmed item. */
function allowWrite(g, did, hex) {
  const h = clean(hex);
  if (!isInt(did) || did < 0 || did > 0xffff) throw new Error(`grant: bad DID ${did}`);
  if (!/^([0-9A-F]{2})+$/.test(h)) throw new Error(`grant: ${h || '(empty)'} is not whole bytes`);
  g.exact.add(`2E${hx(did, 2)}${h}`);
}

/** Session, unlock, SBL load and start, 512-byte upload, reset: the CCC read path. */
function cccRead(g, locate) {
  const addr = locate?.addr;
  if (!isInt(addr)) throw new Error('grant: the CCC plan has no address');
  g.sessions.add(0x01).add(0x02).add(0x03);
  g.levels.add(0x01).add(0x02);
  for (const b of locate?.sbl?.blocks ?? []) {
    const [start, length] = Array.isArray(b) ? b : [b.start, b.length];
    if (!isInt(start) || !isInt(length)) throw new Error('grant: bad SBL block');
    g.downloads.push({ start, length });
  }
  const call = locate?.sbl?.call;
  if (isInt(call)) {
    g.exact.add(`31010301${hx(call, 4)}`);
    g.exact.add(`31010301${hx((call >>> 16) & 0xffff, 2)}`);   // sbl_call_halfword profiles
  }
  g.exact.add(`350044${hx(addr, 4)}${hx(0x200, 4)}`);
  g.exact.add('1101');
  return g;
}

/**
 * @param {string} op
 * @param {object} args the same args the op runs with
 * @returns {object|null} null = default read-only is enough
 */
export function grantFor(op, args = {}) {
  const g = base(op);
  switch (op) {
    case 'ident': case 'scan': case 'dtc_read': case 'dtc_scan':
    case 'did_read': case 'did_poll':
      return preamble(g, args) ? g : null;

    case 'cfg_read': {
      // "auto" resolves inside Python, so both the definition's own level and
      // the automatic 10 03 / 27 03 retry have to be open.
      g.sessions.add(0x01).add(0x03);
      if (isInt(args.session)) g.sessions.add(args.session);
      g.levels.add(0x03).add(0x04);
      if (isInt(args.level)) g.levels.add(args.level).add(args.level + 1);
      return g;
    }

    case 'did_write':
      preamble(g, args);
      allowWrite(g, args.did, args.hex);
      return g;

    case 'cfg_write': {
      const groups = args.plan?.groups ?? [];
      if (!groups.length) throw new Error('grant: the write plan is empty');
      for (const grp of groups) {
        preamble(g, grp);
        for (const it of grp.items ?? []) allowWrite(g, it.did, it.new);
      }
      if (!g.exact.size) throw new Error('grant: the write plan has no DIDs');
      return g;
    }

    case 'dtc_clear':
      g.exact.add('14FFFFFF');
      return g;

    case 'dtc_clear_all':
      g.broadcast.add('7DF:14FFFFFF');
      return g;

    case 'reset': {
      const mode = isInt(args.mode) ? args.mode : 1;
      g.exact.add(`11${hx(mode, 1)}`);
      return g;
    }

    case 'ccc_read':
      return cccRead(g, args.locate);

    case 'ccc_write': {
      const plan = args.plan ?? {};
      const locate = plan.locate ?? {};
      cccRead(g, locate);
      const addr = locate.addr, eraseLen = locate.eraseLen;
      if (!isInt(eraseLen)) throw new Error('grant: the CCC plan has no erase length');
      g.exact.add(`3101FF00${hx(addr, 4)}${hx(eraseLen, 4)}`);
      g.exact.add('31010304');
      g.downloads.push({ start: addr, length: 0x200 });
      return g;
    }

    default:
      return null;                        // every other op lives on the read-only default
  }
}

/** One line for the log, so the user can see what was opened. */
export function describe(g) {
  if (!g) return 'read-only';
  const bits = [];
  if (g.sessions.size) bits.push(`10 ${[...g.sessions].map(s => hx(s, 1)).join('/')}`);
  if (g.levels.size) bits.push(`27 ${[...g.levels].map(s => hx(s, 1)).join('/')}`);
  for (const b of g.downloads) bits.push(`34 0x${b.length.toString(16)} B @0x${b.start.toString(16)}`);
  for (const e of g.exact) bits.push(e.replace(/(..)/g, '$1 ').trim());
  for (const b of g.broadcast) bits.push(`broadcast ${b}`);
  return bits.join(', ') || 'read-only';
}
