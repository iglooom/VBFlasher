// DIDs tab: read, poll and write raw data identifiers, plus the module reset
// that a configuration write needs. Follows the desktop DidTab.

import { el, field, button, hex3, hex4, clock, spaced, copyText } from '../dom.js';
import { DataTable } from '../table.js';

export const id = 'dids';
export const title = 'DIDs';

const COLUMNS = [
  { key: 'time', label: 'time', width: '4.8rem', mono: true },
  { key: 'did', label: 'DID', width: '3.8rem', mono: true },
  { key: 'name', label: 'name (definitions)', width: '13rem' },
  { key: 'len', label: 'len', width: '3rem', mono: true },
  { key: 'hex', label: 'hex', width: null, mono: true },
  { key: 'dec', label: 'ascii / decoded', width: '14rem' },
];

const SESSIONS = [['', 'none'], ['1', '01 default'], ['3', '03 extended'], ['2', '02 programming'],
  ['96', '60 Ford'], ['64', '40 Ford']];
const LEVELS = [['', 'none'], ['1', '27 01'], ['3', '27 03'], ['5', '27 05'], ['17', '27 11']];

const MAX_RANGE = 1024;

/**
 * Same syntax as the desktop DID tab: whitespace or comma separated 2-byte
 * DIDs, with `0x` optional. `AAAA-BBBB` additionally expands to a range.
 * @returns {number[]}
 * @throws {Error} with the message to show the user
 */
export function parseDidList(text) {
  const out = [];
  for (const tok of String(text).replace(/,/g, ' ').split(/\s+/).filter(Boolean)) {
    const dash = tok.indexOf('-', 1);
    if (dash > 0) {
      const a = normDid(tok.slice(0, dash));
      const b = normDid(tok.slice(dash + 1));
      if (a === null || b === null) throw new Error(`${tok}: not a range of 2-byte DIDs`);
      const lo = parseInt(a, 16);
      const hi = parseInt(b, 16);
      if (hi < lo) throw new Error(`${tok}: the range ends before it starts`);
      if (hi - lo + 1 > MAX_RANGE) {
        throw new Error(`${tok}: that is ${hi - lo + 1} DIDs; keep a range under ${MAX_RANGE}`);
      }
      for (let d = lo; d <= hi; d++) out.push(d);
      continue;
    }
    const d = normDid(tok);
    if (d === null) throw new Error(`${tok}: not a 2-byte DID (expected 4 hex digits)`);
    out.push(parseInt(d, 16));
  }
  if (!out.length) throw new Error('List at least one DID, for example F188 F111.');
  return out;
}

/** vbflasher._norm_did */
function normDid(did) {
  const d = String(did).toUpperCase().replace(/0X/g, '').replace(/ /g, '');
  return /^[0-9A-F]{4}$/.test(d) ? d : null;
}

/** Even number of hex digits, `0x` and spaces allowed. */
export function parseHexBytes(text) {
  const h = String(text).toUpperCase().replace(/0X/g, '').replace(/[\s_]/g, '');
  if (!h) throw new Error('Enter the bytes to write, as hex.');
  if (h.length % 2) throw new Error(`${text.trim()}: an odd number of hex digits`);
  if (!/^[0-9A-F]+$/.test(h)) throw new Error(`${text.trim()}: not hex bytes`);
  return h;
}

export function create(ctx) {
  const table = new DataTable({
    columns: COLUMNS,
    label: 'DID values',
    minWidth: '52rem',
    empty: 'Read or poll some DIDs to see values here.',
  });

  const dids = el('input', {
    type: 'text', value: ctx.settings.get('dids', 'F188 F111 F113 F190'),
    autocomplete: 'off', spellcheck: 'false',
  });
  const session = select(SESSIONS, ctx.settings.get('didSession', ''));
  const level = select(LEVELS, ctx.settings.get('didLevel', ''));
  const interval = el('input', { type: 'number', min: '0', max: '3600', step: '0.1', value: String(ctx.settings.get('didInterval', 1)) });
  interval.classList.add('hex');
  const changes = el('input', { type: 'checkbox' });
  changes.checked = ctx.settings.get('didChanges', true);
  const until = el('input', { type: 'text', placeholder: 'hex prefix, e.g. 01', autocomplete: 'off' });
  const wDid = el('input', { class: 'hex', placeholder: 'DID', maxlength: 6, autocomplete: 'off' });
  const wHex = el('input', { type: 'text', placeholder: 'new bytes, hex', autocomplete: 'off', spellcheck: 'false' });

  const readBtn = button('Read', read);
  const pollBtn = button('Poll', poll);
  const writeBtn = button('Write one DID…', write, { class: 'danger' });
  const resetBtn = button('Reset module…', reset, { class: 'danger' });

  const element = el('div', {},
    el('div', { class: 'controls' },
      field('DIDs', dids, { grow: true }),
      readBtn, pollBtn,
      button('Clear table', () => { table.clear(); ctx.status(''); })),
    el('div', { class: 'controls' },
      field('session', session),
      field('unlock', level),
      field('poll every s', interval),
      el('label', { class: 'grp' }, changes, 'changes only'),
      field('stop on value', until, { grow: true })),
    el('div', { class: 'controls' },
      field('write DID', wDid),
      field('bytes', wHex, { grow: true }),
      writeBtn, resetBtn,
      el('span', { class: 'grow' }),
      button('Copy row', () => copyText(table.rowText(table.selected())))),
    table.element,
    el('p', { class: 'hint' },
      'DIDs: four hex digits each, separated by spaces or commas; DE00-DE04 reads a range. '
      + 'Session and unlock are applied once before the reads. A write always reads the DID '
      + 'first and shows old → new bytes before anything is sent. Stop is in the top bar.'));

  // -- helpers ------------------------------------------------------------

  function select(pairs, value) {
    const s = el('select', {}, pairs.map(([v, t]) => el('option', { value: v, text: t })));
    s.value = pairs.some(([v]) => v === value) ? value : '';
    return s;
  }

  const sessionArg = () => (session.value === '' ? null : Number(session.value));
  const levelArg = () => (level.value === '' ? null : Number(level.value));

  function target() {
    const m = ctx.moduleArg();
    if (!m) {
      ctx.status('No module selected. Pick one in the top bar.', 'bad');
      return null;
    }
    return m;
  }

  function didList() {
    try {
      const out = parseDidList(dids.value);
      ctx.settings.set('dids', dids.value);
      return out;
    } catch (e) {
      ctx.status(e.message, 'bad');
      dids.focus();
      return null;
    }
  }

  function addRow(ev) {
    const hex = ev.hex ?? null;
    const bad = !hex;
    table.append({
      id: `${Date.now()}-${table.rows.length}`,
      cells: [
        clock(),
        hex4(ev.did),
        ev.name ?? '',
        hex ? String(hex.length / 2) : '',
        hex ? spaced(hex) : (ev.error || 'no response'),
        ev.display ?? ev.ascii ?? '',
      ],
      cellClass: bad ? { 4: 'bad' } : {},
      data: ev,
    });
  }

  function remember() {
    ctx.settings.set('didSession', session.value);
    ctx.settings.set('didLevel', level.value);
    ctx.settings.set('didInterval', Number(interval.value));
    ctx.settings.set('didChanges', changes.checked);
  }

  // -- operations ---------------------------------------------------------

  async function read() {
    const m = target();
    const list = didList();
    if (!m || !list) return;
    remember();
    const name = ctx.module().short || ctx.module().name;
    const d = await ctx.run({
      label: `Read ${list.length} DID${list.length === 1 ? '' : 's'} on ${name}`,
      op: 'did_read',
      args: { module: m, dids: list, session: sessionArg(), level: levelArg() },
      quiet: true,
      onEvent: ev => { if (ev?.kind === 'did') addRow(ev); },
    });
    if (!d) return;
    ctx.status(`${name}: ${d.ok} of ${d.total} DID(s) answered.`, d.ok ? 'ok' : 'bad');
  }

  async function poll() {
    const m = target();
    const list = didList();
    if (!m || !list) return;
    let untilHex = null;
    if (until.value.trim()) {
      try {
        untilHex = parseHexBytes(until.value);
      } catch (e) {
        ctx.status(`stop on value: ${e.message}`, 'bad');
        until.focus();
        return;
      }
    }
    remember();
    const name = ctx.module().short || ctx.module().name;
    const d = await ctx.run({
      label: `Poll ${list.length} DID${list.length === 1 ? '' : 's'} on ${name}`,
      op: 'did_poll',
      args: {
        module: m,
        dids: list,
        session: sessionArg(),
        level: levelArg(),
        interval: Number(interval.value) || 0,
        changes: changes.checked,
        until: untilHex,
      },
      quiet: true,
      onEvent: ev => { if (ev?.kind === 'did') addRow(ev); },
    });
    if (!d) return;
    ctx.status(`Poll ended after ${d.rounds} round(s)`
      + (d.reached ? ' — the value you waited for arrived' : d.stopped ? ' — stopped' : ''),
    d.reached ? 'ok' : '');
  }

  async function write() {
    const m = target();
    if (!m) return;
    const mod = ctx.module();
    const d = normDid(wDid.value);
    if (d === null) {
      ctx.status(`${wDid.value.trim() || '(empty)'}: not a 2-byte DID (expected 4 hex digits)`, 'bad');
      wDid.focus();
      return;
    }
    let newHex;
    try {
      newHex = parseHexBytes(wHex.value);
    } catch (e) {
      ctx.status(e.message, 'bad');
      wHex.focus();
      return;
    }
    const did = parseInt(d, 16);
    remember();

    // Always read first: the confirmation has to show what is being replaced.
    let before = null;
    let beforeName = '';
    const r = await ctx.run({
      label: `Read ${d} before writing`,
      op: 'did_read',
      args: { module: m, dids: [did], session: sessionArg(), level: levelArg() },
      quiet: true,
      onEvent: ev => {
        if (ev?.kind !== 'did') return;
        addRow(ev);
        before = ev.hex ?? null;
        beforeName = ev.name ?? '';
      },
    });
    if (!r) return;
    if (before === null) {
      ctx.status(`${mod.short || mod.name} did not return DID ${d}; not writing.`, 'bad');
      return;
    }

    const lenNote = before.length !== newHex.length
      ? `The length changes from ${before.length / 2} to ${newHex.length / 2} byte(s). `
        + 'Modules usually refuse a different length, and a module that accepts it may store nonsense.'
      : null;

    const ok = await ctx.confirm({
      title: `Write DID ${d}`,
      lead: `Send 2E ${d} to ${mod.name}.`,
      rows: [
        ['Module', mod.name],
        ['Bus', ctx.state.busOverride ? `${ctx.state.busOverride} (override)` : mod.bus],
        ['CAN id', `0x${hex3(mod.txid)}`],
        ['F111', ctx.state.ident[mod.txid]?.F111 ?? null],
        ['DID', `${d}${beforeName ? `  ${beforeName}` : ''}`],
        ['Session', session.selectedOptions[0].textContent],
        ['Unlock', level.selectedOptions[0].textContent],
      ],
      diff: `old  ${spaced(before)}\nnew  ${spaced(newHex)}`,
      note: lenNote,
      confirmText: 'Write it',
      danger: true,
    });
    if (!ok) { ctx.status('Write cancelled; nothing was sent.', ''); return; }

    const res = await ctx.run({
      label: `Write DID ${d} on ${mod.short || mod.name}`,
      op: 'did_write',
      args: { module: m, did, hex: newHex, session: sessionArg(), level: levelArg() },
      write: true,
      quiet: true,
    });
    if (!res) return;
    addRow({ kind: 'did', did, hex: res.after ?? null, name: beforeName, error: res.reply });
    if (!res.ok) {
      ctx.status(`${mod.short || mod.name} refused the write: ${res.reply ?? 'no 6E reply'}. `
        + 'The old value is unchanged.', 'bad');
      return;
    }
    if (res.match) {
      ctx.status(`Written and read back: DID ${d} now reads ${spaced(res.after ?? newHex)}.`, 'ok');
      ctx.log.info(`2E ${d}: OK, read-back matches`);
    } else {
      ctx.status(`Write accepted but the read-back does NOT match: wrote ${spaced(newHex)}, `
        + `read ${spaced(res.after ?? '')}. Check the module before trusting it.`, 'bad');
      ctx.log.error(`2E ${d}: read-back does NOT match`);
    }
  }

  async function reset() {
    const m = target();
    if (!m) return;
    const mod = ctx.module();
    const ok = await ctx.confirm({
      title: 'Reset module',
      lead: `Send 11 01 (hard reset) to ${mod.name}.`,
      rows: [
        ['Module', mod.name],
        ['Bus', ctx.state.busOverride ? `${ctx.state.busOverride} (override)` : mod.bus],
        ['CAN id', `0x${hex3(mod.txid)}`],
        ['F111', ctx.state.ident[mod.txid]?.F111 ?? null],
      ],
      note: 'The module stops answering for a few seconds and restarts. Do not do this while '
        + 'the car is moving.',
      confirmText: 'Reset it',
      danger: true,
    });
    if (!ok) { ctx.status('Reset cancelled; nothing was sent.', ''); return; }
    const d = await ctx.run({
      label: `Reset ${mod.short || mod.name}`,
      op: 'reset',
      args: { module: m, mode: 1 },
      write: true,
      quiet: true,
    });
    if (!d) return;
    ctx.status(d.ok
      ? `${mod.short || mod.name} accepted the reset; give it a few seconds to come back.`
      : `${mod.short || mod.name} did not confirm the reset.`, d.ok ? 'ok' : 'bad');
  }

  // -- wiring --------------------------------------------------------------

  dids.addEventListener('keydown', e => { if (e.key === 'Enter') { read(); e.preventDefault(); } });
  wHex.addEventListener('keydown', e => { if (e.key === 'Enter') { write(); e.preventDefault(); } });
  ctx.on('busy', b => { for (const x of [readBtn, pollBtn, writeBtn, resetBtn]) x.disabled = b; });

  return { element };
}
