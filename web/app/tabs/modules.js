// Modules tab: scan the registered module profiles and show what answered.
// Mirrors the desktop ModulesTab, including the column set.

import { el, button, hex3, copyText } from '../dom.js';
import { DataTable } from '../table.js';

export const id = 'modules';
export const title = 'Modules';

const COLUMNS = [
  { key: 'name', label: 'Module', width: '11rem', sortable: true },
  { key: 'ids', label: 'TX/RX', width: '4.3rem', mono: true, sortable: true },
  { key: 'bus', label: 'Bus', width: '4.6rem', sortable: true },
  { key: 'status', label: 'Status', width: '6.4rem', sortable: true },
  { key: 'f111', label: 'F111 hardware', width: '7.1rem', mono: true },
  { key: 'f188', label: 'F188 software', width: '7.1rem', mono: true },
  { key: 'f110', label: 'F110 spec', width: '7.1rem', mono: true },
  { key: 'f113', label: 'F113 assembly', width: '7.1rem', mono: true },
  { key: 'f124', label: 'F124 cal', width: '7.1rem', mono: true },
  { key: 'vin', label: 'VIN', width: '8.7rem', mono: true },
  { key: 'def', label: 'Best definition', width: null },
];

export function create(ctx) {
  const table = new DataTable({
    columns: COLUMNS,
    label: 'Modules',
    minWidth: '78rem',
    empty: 'Press "Scan all modules" to read the identity DIDs of every registered module.',
    onActivate: row => use(row.id),
  });

  const scanAll = button('Scan all modules', () => scan(reachableTxids()));
  const scanOne = button('Scan selected', () => {
    const row = table.selected();
    if (!row) return ctx.status('Select a row first.', 'bad');
    return scan([Number(row.id)]);
  });
  const useBtn = button('Use this module', () => {
    const row = table.selected();
    if (!row) return ctx.status('Select a row first.', 'bad');
    return use(row.id);
  });

  const element = el('div', {},
    el('div', { class: 'controls' },
      scanAll, scanOne, useBtn,
      el('span', { class: 'grow' }),
      button('Copy cell', () => copyText(table.cellText())),
      button('Copy row', () => copyText(table.rowText(table.selected())))),
    table.element,
    el('p', { class: 'hint' },
      'Scan reads the identity DIDs of every registered module on its own bus; the bus wiring '
      + 'override in the top bar sends them all to one bus instead. Double-click a row or press '
      + 'Enter to make it the current module. Ctrl+C copies the selected cell, Ctrl+Shift+C the row.'));

  function fill() {
    table.setRows(ctx.modules().map(rowFor));
    if (!table.selected()) {
      const cur = ctx.module();
      if (cur) table.select(String(cur.txid), 0, { focus: false });
    }
  }

  function rowFor(m) {
    const why = ctx.reach(m.bus);
    const old = table.get(String(m.txid));
    const cells = old ? old.cells.slice() : new Array(COLUMNS.length).fill('');
    cells[0] = m.name;
    cells[1] = `${hex3(m.txid)}/${m.rxid ? hex3(m.rxid) : '—'}`;
    cells[2] = m.bus;
    if (why) cells[3] = 'out of reach';
    else if (cells[3] === 'out of reach') cells[3] = '';
    return {
      id: String(m.txid),
      cells,
      cellClass: { 3: why ? 'dim' : (old?.cellClass?.[3] ?? '') },
      data: { module: m, why },
      sort: { ids: m.txid },
    };
  }

  function reachableTxids() {
    const all = ctx.modules();
    const ok = all.filter(m => !ctx.reach(m.bus));
    const skipped = all.length - ok.length;
    if (skipped) {
      ctx.log.warn(`skipping ${skipped} module(s) on a bus this adapter cannot reach; `
        + 'set a bus wiring override to include them');
    }
    return ok.map(m => m.txid);
  }

  async function scan(txids) {
    if (!txids.length) {
      ctx.status('No module on a reachable bus. Set a bus wiring override, or use gs_usb.', 'bad');
      return;
    }
    for (const t of txids) mark(t, '…', '');
    const d = await ctx.run({
      label: `Scan ${txids.length} module${txids.length === 1 ? '' : 's'}`,
      op: 'scan',
      args: { txids },
      quiet: true,
      onEvent: ev => { if (ev?.kind === 'scan') got(ev); },
    });
    if (!d) return;
    ctx.status(`${d.present} of ${d.total} module(s) answered` + (d.stopped ? ' — stopped early' : ''),
      d.present ? 'ok' : 'bad');
  }

  function mark(txid, text, cls) {
    const row = table.get(String(txid));
    if (!row) return;
    row.cells[3] = text;
    row.cellClass = { ...row.cellClass, 3: cls };
    table.upsert(row);
  }

  function got(ev) {
    const row = table.get(String(ev.txid));
    if (!row) return;
    const d = ev.dids || {};
    row.cells[3] = ev.present ? 'present' : (ev.error || 'silent');
    row.cellClass = { ...row.cellClass, 3: ev.present ? 'ok' : 'dim' };
    const vals = [d.F111, d.F188, d.F110, d.F113, d.F124, d.F190];
    vals.forEach((v, i) => { row.cells[4 + i] = v ?? ''; });
    row.cells[10] = ev.definition ?? (ev.present ? '—' : '');
    table.upsert(row);
    // Shared with the DIDs tab so a write dialog can show F111 without re-reading.
    if (ev.present) ctx.state.ident[ev.txid] = d;
  }

  function use(idStr) {
    const row = table.get(idStr);
    const why = row?.data?.why;
    ctx.setModule(Number(idStr));
    ctx.status(why
      ? `${row.cells[0]} selected, but ${why}`
      : `${row ? row.cells[0] : idStr} is now the current module.`, why ? 'warn' : 'ok');
  }

  ctx.on('modules', fill);
  ctx.on('connect', fill);
  ctx.on('ident', got);                             // the Ident button in the top bar
  ctx.on('disconnect', fill);
  ctx.on('busy', b => { for (const b2 of [scanAll, scanOne]) b2.disabled = b; });

  return { element, onShow: fill };
}
