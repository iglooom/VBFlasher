// Files tab: get VBFs by part number, check them, save them.

import { el, field, button, hex3, download, copyText, bytesText } from '../dom.js';
import { DataTable } from '../table.js';

export const id = 'files';
export const title = 'Files';

const COLUMNS = [
  { key: 'pn', label: 'Part number', width: '11rem', mono: true, sortable: true },
  { key: 'type', label: 'Type', width: '6rem', sortable: true },
  { key: 'ecu', label: 'Module', width: '7rem', sortable: true },
  { key: 'size', label: 'Size', width: '6rem', sortable: true },
  { key: 'blocks', label: 'Blocks', width: '4.5rem', sortable: true },
  { key: 'source', label: 'From', width: '5rem', sortable: true },
  { key: 'check', label: 'Check', width: null },
];

export function create(ctx) {
  const table = new DataTable({
    columns: COLUMNS,
    label: 'Downloaded files',
    minWidth: '52rem',
    empty: 'Enter one or more part numbers and press Get files.',
    onActivate: row => save([row]),
  });
  const files = new Map();                 // part number -> Uint8Array, checked

  const parts = el('input', {
    type: 'text', size: 48, placeholder: 'e.g. DV6T-14C097-AB LB5T-14G139-SR',
    autocomplete: 'off', spellcheck: 'false',
  });
  const getBtn = button('Get files', () => get(parts.value));
  const saveBtn = button('Save selected', () => {
    const row = table.selected();
    return row ? save([row]) : ctx.status('Select a row first.', 'bad');
  });
  const saveAll = button('Save all', () => save(table.rows));

  const element = el('div', {},
    el('div', { class: 'controls' },
      field('part numbers', parts), getBtn, saveBtn, saveAll,
      el('span', { class: 'grow' }),
      button('Copy row', () => copyText(table.rowText(table.selected())))),
    table.element,
    el('p', { class: 'hint' },
      'Files come from the part-search service. Each one is checked before it can be saved: the part number in its '
      + 'header, its length and every CRC. Files over 64 MB are saved directly and not checked.'));

  async function get(text) {
    const list = [...new Set(String(text).toUpperCase().split(/[\s,;]+/).filter(Boolean))];
    if (!list.length) return ctx.status('Enter a part number, e.g. DV6T-14C097-AB.', 'bad');
    let good = 0, stopped = false;
    for (const [i, pn] of list.entries()) {
      const show = (check, cls = '') => put(pn, { check }, cls);
      show('downloading…');
      const d = await ctx.run({
        label: `Get ${pn} (${i + 1} of ${list.length})`, op: 'vbf_get', args: { pn }, quiet: true, offline: true,
        onEvent: e => { if (e?.kind === 'download') show(`${bytesText(e.done)}${e.total ? ` of ${bytesText(e.total)}` : ''}`); },
        onError: e => { stopped = e.code === 'cancelled'; show(e.message, 'bad'); },
      });
      if (!d) {
        if (stopped) break;
        continue;
      }
      if (d.large) {
        put(d.pn, { size: d.size, check: 'too large to check here; Save downloads it directly' }, 'warn', d.href);
      } else {
        files.set(d.pn, d.bytes);
        const m = ctx.modules().find(x => x.txid === d.info.ecu);
        put(d.pn, {
          type: d.info.type,
          ecu: d.info.ecu === null ? '' : `${m?.short ? `${m.short} ` : ''}0x${hex3(d.info.ecu)}`,
          size: d.bytes.length, blocks: d.info.blocks, source: d.source, check: 'OK: part number and CRCs match',
        }, 'ok');
      }
      good++;
    }
    return ctx.status(`${good} of ${list.length} file(s) ready.`, good === list.length ? 'ok' : 'bad');
  }

  function put(pn, v, cls = '', href = null) {
    table.upsert({
      id: pn,
      cells: [pn, v.type ?? '', v.ecu ?? '', v.size ? bytesText(v.size) : '', v.blocks ?? '', v.source ?? '', v.check],
      cellClass: { 6: cls },
      sort: { size: v.size ?? 0, blocks: v.blocks ?? 0 },
      data: { href },
    });
  }

  function save(rows) {
    let n = 0;
    for (const row of rows) {
      if (files.has(row.id)) download(`${row.id}.vbf`, files.get(row.id), 'application/octet-stream');
      else if (row.data?.href) el('a', { href: row.data.href, download: `${row.id}.vbf` }).click();
      else continue;
      n++;
    }
    ctx.status(n ? `Saved ${n} file(s).` : 'Nothing to save yet.', n ? 'ok' : 'bad');
  }

  parts.addEventListener('keydown', e => { if (e.key === 'Enter') { get(parts.value); e.preventDefault(); } });
  ctx.on('busy', b => { getBtn.disabled = b; });
  ctx.on('files', list => { parts.value = list.join(' '); get(parts.value); });   // from the Ident window

  return { element };
}
