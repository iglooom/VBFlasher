// DTCs tab: read, scan every module, clear one, clear all. Wording and the
// column set follow the desktop DtcTab.

import { el, field, button, hex3, csv, download, copyText, fileStamp } from '../dom.js';
import { DataTable } from '../table.js';

export const id = 'dtc';
export const title = 'DTCs';

const COLUMNS = [
  { key: 'module', label: 'Module', width: '6.5rem', sortable: true },
  { key: 'code', label: 'DTC', width: '5.5rem', mono: true, sortable: true },
  { key: 'raw', label: 'raw', width: '5rem', mono: true, sortable: true },
  { key: 'status', label: 'status', width: '4.5rem', mono: true, sortable: true },
  { key: 'flags', label: 'flags', width: '18rem', sortable: true },
  { key: 'text', label: 'description', width: null },
];

export function create(ctx) {
  const table = new DataTable({
    columns: COLUMNS,
    label: 'Diagnostic trouble codes',
    minWidth: '56rem',
    empty: 'No DTCs read yet.',
  });

  const mask = el('input', { class: 'hex', value: ctx.settings.get('dtcMask', 'FF'), maxlength: 4 });
  const notDone = el('input', { type: 'checkbox' });
  notDone.checked = ctx.settings.get('dtcNotDone', false);
  const filter = el('input', { type: 'search', placeholder: 'filter code or text', autocomplete: 'off' });

  let all = [];        // every DTC read, before the "not completed" and text filters

  const readBtn = button('Read DTCs', read);
  const scanBtn = button('Scan all modules', scanAll);
  const clearBtn = button('Clear DTCs on this module', clearOne, { class: 'danger' });
  const clearAllBtn = button('Clear ALL (7DF broadcast)', clearAll, { class: 'danger' });

  const element = el('div', {},
    el('div', { class: 'controls' },
      readBtn, scanBtn,
      field('status mask 0x', mask),
      el('label', { class: 'grp' }, notDone, 'show not-completed'),
      field('filter', filter),
      button('Export CSV', exportCsv),
      button('Copy row', () => copyText(table.rowText(table.selected())))),
    el('div', { class: 'controls' }, clearBtn, clearAllBtn),
    table.element,
    el('p', { class: 'hint' },
      'Status mask is the 19 02 availability mask; 0xFF asks for everything. Codes that are '
      + 'stored but not confirmed this drive cycle are hidden unless "show not-completed" is '
      + 'ticked. Descriptions come from the definitions database, loaded on first use.'));

  // -- helpers ------------------------------------------------------------

  function maskValue() {
    const raw = mask.value.trim().replace(/^0x/i, '');
    const v = parseInt(raw, 16);
    if (!/^[0-9a-f]{1,2}$/i.test(raw) || Number.isNaN(v)) {
      ctx.status(`status mask ${mask.value.trim() || '(empty)'}: enter one or two hex digits, e.g. FF.`, 'bad');
      mask.focus();
      return null;
    }
    ctx.settings.set('dtcMask', raw.toUpperCase());
    return v;
  }

  function target() {
    const m = ctx.moduleArg();
    if (!m) {
      ctx.status('No module selected. Pick one in the top bar.', 'bad');
      return null;
    }
    return m;
  }

  function rowsFrom(short, dtcs) {
    return (dtcs ?? []).map(d => ({
      id: `${short}:${d.raw}:${d.status}`,
      cells: [short, d.code, hexN(d.raw), `0x${String(d.status.toString(16).toUpperCase()).padStart(2, '0')}`,
        d.statusText ?? '', d.text ?? ''],
      sort: { raw: d.raw, status: d.status },
      data: d,
    }));
  }

  const hexN = n => n.toString(16).toUpperCase().padStart(6, '0');

  function apply() {
    const q = filter.value.trim().toLowerCase();
    const shown = all.filter(r => (notDone.checked || r.data.actual)
      && (!q || r.cells.some(c => String(c ?? '').toLowerCase().includes(q))));
    table.emptyText = all.length
      ? `All ${all.length} code(s) are filtered out. Clear the filter or tick "show not-completed".`
      : 'No DTCs read yet.';
    table.setRows(shown);
    return { shown: shown.length, hidden: all.length - shown.length };
  }

  // -- operations ---------------------------------------------------------

  async function read() {
    const m = target();
    const mv = maskValue();
    if (!m || mv === null) return;
    const name = ctx.module().short || ctx.module().name;
    const d = await ctx.run({
      label: `Read DTCs on ${name}`,
      op: 'dtc_read',
      args: { module: m, mask: mv },
      quiet: true,
    });
    if (!d) return;
    all = rowsFrom(name, d.dtcs);
    const { shown, hidden } = apply();
    ctx.log.info(`${d.dtcs.length} DTC(s), availability mask 0x${(d.avail ?? 0).toString(16).toUpperCase()}`);
    ctx.status(d.dtcs.length === 0
      ? `${name}: no DTCs stored.`
      : `${name}: ${shown} shown${hidden ? `, ${hidden} hidden` : ''} of ${d.dtcs.length}.`,
    d.dtcs.length ? '' : 'ok');
  }

  async function scanAll() {
    const mv = maskValue();
    if (mv === null) return;
    const txids = ctx.modules().filter(m => !ctx.reach(m.bus)).map(m => m.txid);
    if (!txids.length) {
      ctx.status('No module on a reachable bus. Set a bus wiring override, or use gs_usb.', 'bad');
      return;
    }
    all = [];
    apply();
    let answered = 0;
    const d = await ctx.run({
      label: `Scan DTCs on ${txids.length} modules`,
      op: 'dtc_scan',
      args: { txids, mask: mv },
      quiet: true,
      onEvent: ev => {
        if (ev?.kind !== 'dtc') return;
        if (ev.dtcs) {
          answered++;
          all = all.concat(rowsFrom(ev.short || hex3(ev.txid), ev.dtcs));
          apply();
        } else if (ev.error) {
          ctx.log.warn(`${ev.short || hex3(ev.txid)}: ${ev.error}`);
        }
      },
    });
    if (!d) return;
    const { shown } = apply();
    ctx.status(`${answered} of ${d.total} module(s) answered, ${shown} code(s) shown`
      + (d.stopped ? ' — stopped early' : ''), 'ok');
  }

  async function clearOne() {
    const m = target();
    if (!m) return;
    const mod = ctx.module();
    const name = mod.short || mod.name;
    const ok = await ctx.confirm({
      title: 'Clear DTCs',
      lead: `Send 14 FFFFFF (clearDiagnosticInformation) to ${mod.name}.`,
      rows: [
        ['Module', mod.name],
        ['Bus', ctx.state.busOverride ? `${ctx.state.busOverride} (override)` : mod.bus],
        ['CAN id', `0x${hex3(mod.txid)}`],
        ['F111', ctx.state.ident[mod.txid]?.F111 ?? null],
      ],
      note: 'Stored freeze-frame data is lost. The codes come back if the fault is still present.',
      confirmText: 'Clear DTCs',
      danger: true,
    });
    if (!ok) { ctx.status('Clear cancelled; nothing was sent.', ''); return; }
    const d = await ctx.run({
      label: `Clear DTCs on ${name}`,
      op: 'dtc_clear',
      args: { module: m },
      write: true,
      quiet: true,
    });
    if (!d) return;
    ctx.log.info(`14 clearDiagnosticInformation: ${d.ok ? 'OK (54)' : `FAILED ${d.reply ?? ''}`}`);
    if (!d.ok) {
      ctx.status(`${name} refused the clear: ${d.reply ?? 'no 54 reply'}.`, 'bad');
      return;
    }
    ctx.status(`${name}: cleared, reading back…`, 'ok');
    await read();
  }

  async function clearAll() {
    const buses = ctx.buses();
    if (!buses.length) {
      await ctx.tell('Clear ALL DTCs', 'Nothing is connected, so there is no bus to broadcast on.',
        'Connect an adapter first.');
      return;
    }
    const ok = await ctx.confirm({
      title: 'Clear DTCs on EVERY module',
      lead: `Broadcast 14 FFFFFF to the functional address 0x7DF on ${buses.join(', ')}, five times per bus.`,
      rows: [['Buses', buses.join(', ')], ['Request', '7DF: 14 FF FF FF  ×5 per bus']],
      note: 'This is a broadcast: every module on the bus clears, including ones you did not '
        + 'select, and nothing confirms it. There is no reply to check and no way to undo it.',
      ack: 'I understand this clears every module on these buses and is not confirmed.',
      confirmText: 'Broadcast the clear',
      danger: true,
    });
    if (!ok) { ctx.status('Broadcast cancelled; nothing was sent.', ''); return; }
    const d = await ctx.run({
      label: 'Clear DTCs on ALL modules',
      op: 'dtc_clear_all',
      args: { buses },
      write: true,
      quiet: true,
    });
    if (!d) return;
    for (const b of d.sent ?? []) ctx.log.info(`${b}: sent 7DF 04 14 FF FF FF x5 [unconfirmed]`);
    ctx.status(`Broadcast sent on ${(d.sent ?? buses).join(', ')}. Nothing confirms it — `
      + 'read the DTCs again to see what cleared.', 'warn');
  }

  function exportCsv() {
    const rows = table.matrix();
    if (rows.length < 2) { ctx.status('Nothing to export yet.', 'bad'); return; }
    const stamp = fileStamp();
    download(`vbflasher-dtcs-${stamp}.csv`, csv(rows), 'text/csv');
    ctx.status(`Exported ${rows.length - 1} row(s) to CSV.`, 'ok');
  }

  // -- wiring -------------------------------------------------------------

  filter.addEventListener('input', apply);
  notDone.addEventListener('change', () => {
    ctx.settings.set('dtcNotDone', notDone.checked);
    apply();
  });
  ctx.on('busy', b => { for (const x of [readBtn, scanBtn, clearBtn, clearAllBtn]) x.disabled = b; });

  return { element };
}
