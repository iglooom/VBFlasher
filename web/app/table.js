// Shared dense table: fixed column widths (so arriving results never move the
// layout), sticky header, row and cell selection, keyboard navigation, copy and
// optional sorting. Every tab in the page uses this.

import { el, copyText } from './dom.js';

const MAX_ROWS = 20_000;        // a poll left running overnight must not eat the tab

export class DataTable {
  /**
   * @param {{columns:Array<{key:string,label:string,width:string,mono?:boolean,
   *          sortable?:boolean,title?:string}>,
   *          onActivate?:(row)=>void, empty?:string, label?:string,
   *          onSelect?:(row)=>void}} o
   */
  constructor(o) {
    this.columns = o.columns;
    this.onActivate = o.onActivate;
    this.onSelect = o.onSelect;
    this.emptyText = o.empty || 'No results yet.';
    this.rows = [];
    this.index = new Map();      // row id -> row
    this.trs = new Map();        // row id -> <tr>
    this.sortKey = null;
    this.sortDir = 1;
    this.filterFn = null;
    this.selectedId = null;
    this.selectedCol = 0;

    const cg = el('colgroup', {}, this.columns.map(c => el('col', { span: 1 })));
    this.columns.forEach((c, i) => { if (c.width) cg.children[i].style.width = c.width; });

    this.thead = el('tr', {}, this.columns.map((c, i) => {
      const th = el('th', {
        text: c.label,
        class: (c.mono ? 'mono ' : '') + (c.sortable ? 'sortable' : ''),
        scope: 'col',
        title: c.title || c.label,
      });
      if (c.sortable) {
        th.setAttribute('aria-sort', 'none');
        th.tabIndex = 0;
        const go = () => this.sortBy(c.key);
        th.addEventListener('click', go);
        th.addEventListener('keydown', e => {
          if (e.key === 'Enter' || e.key === ' ') { go(); e.preventDefault(); }
        });
      }
      return th;
    }));

    this.tbody = el('tbody');
    this.table = el('table', { class: 'data' },
      cg, el('thead', {}, this.thead), this.tbody);
    this.emptyNote = el('div', { class: 'empty', text: this.emptyText });
    this.element = el('div', { class: 'tablewrap', role: 'group', 'aria-label': o.label || 'Results' },
      this.table, this.emptyNote);
    if (o.minWidth) this.table.style.minWidth = o.minWidth;

    this.tbody.addEventListener('click', e => {
      const td = e.target.closest('td');
      if (!td) return;
      this.select(td.parentElement.dataset.id, td.cellIndex, { focus: false });
    });
    this.tbody.addEventListener('dblclick', e => {
      const tr = e.target.closest('tr');
      if (tr) this._activate(tr.dataset.id);
    });
    this.tbody.addEventListener('keydown', e => this._key(e));
  }

  // -- data ---------------------------------------------------------------

  /**
   * @param {{id:string, cells:Array<string|null>, cellClass?:Object<number,string>,
   *          sort?:Object, data?:any}} row
   */
  setRows(rows) {
    this.rows = rows.slice(0, MAX_ROWS);
    this.index = new Map(this.rows.map(r => [r.id, r]));
    this.render();
  }

  clear() {
    this.rows = [];
    this.index.clear();
    this.selectedId = null;
    this.render();
  }

  /** Add one row to the end without rebuilding the table (polls, DID reads). */
  append(row) {
    this.rows.push(row);
    this.index.set(row.id, row);
    if (this.rows.length > MAX_ROWS) {
      const gone = this.rows.shift();
      this.index.delete(gone.id);
      this.trs.get(gone.id)?.remove();
      this.trs.delete(gone.id);
    }
    if (this.sortKey || this.filterFn) { this.render(); return; }
    this.emptyNote.hidden = true;
    const tr = this._tr(row);
    this.tbody.append(tr);
    this.element.scrollTop = this.element.scrollHeight;
  }

  /** Replace a row's cells in place, keeping scroll position and selection. */
  upsert(row) {
    const old = this.index.get(row.id);
    if (!old) { this.append(row); return; }
    Object.assign(old, row);
    const tr = this.trs.get(row.id);
    if (tr) this._fill(tr, old);
    else this.render();
  }

  get(id) { return this.index.get(id); }

  /** Rows as shown: filtered and sorted. */
  view() {
    let out = this.filterFn ? this.rows.filter(this.filterFn) : this.rows.slice();
    if (this.sortKey) {
      const i = this.columns.findIndex(c => c.key === this.sortKey);
      out.sort((a, b) => this.sortDir * cmp(key(a, this.sortKey, i), key(b, this.sortKey, i)));
    }
    return out;
  }

  setFilter(fn) {
    this.filterFn = fn;
    this.render();
  }

  sortBy(k) {
    if (this.sortKey === k) this.sortDir = -this.sortDir;
    else { this.sortKey = k; this.sortDir = 1; }
    for (const th of this.thead.children) {
      const c = this.columns[th.cellIndex];
      if (c.sortable) {
        th.setAttribute('aria-sort', c.key === this.sortKey
          ? (this.sortDir > 0 ? 'ascending' : 'descending') : 'none');
      }
    }
    this.render();
  }

  // -- rendering ----------------------------------------------------------

  render() {
    const rows = this.view();
    this.trs.clear();
    const frag = document.createDocumentFragment();
    for (const r of rows) frag.append(this._tr(r));
    this.tbody.replaceChildren(frag);
    this.emptyNote.hidden = rows.length > 0;
    this.emptyNote.textContent = this.emptyText;
    if (this.selectedId && !this.trs.has(this.selectedId)) this.selectedId = null;
    if (this.selectedId) this._paint();
  }

  _tr(row) {
    const tr = el('tr', { 'data-id': row.id });
    tr.tabIndex = -1;
    for (const c of this.columns) {
      tr.append(el('td', { class: c.mono ? 'mono' : '' }));
    }
    this._fill(tr, row);
    this.trs.set(row.id, tr);
    return tr;
  }

  _fill(tr, row) {
    this.columns.forEach((c, i) => {
      const td = tr.children[i];
      const v = row.cells[i];
      const text = v === null || v === undefined ? '' : String(v);
      td.textContent = text;
      td.title = text;
      td.className = (c.mono ? 'mono' : '') + (row.cellClass?.[i] ? ` ${row.cellClass[i]}` : '');
    });
    if (row.id === this.selectedId) {
      tr.setAttribute('aria-selected', 'true');
      tr.tabIndex = 0;
    }
  }

  // -- selection ----------------------------------------------------------

  select(id, col = this.selectedCol, { focus = true } = {}) {
    if (!this.trs.has(id)) return;
    this.selectedId = id;
    this.selectedCol = Math.max(0, Math.min(col, this.columns.length - 1));
    this._paint();
    if (focus) this.trs.get(id).focus();
    this.onSelect?.(this.index.get(id));
  }

  _paint() {
    for (const [id, tr] of this.trs) {
      const on = id === this.selectedId;
      if (on) tr.setAttribute('aria-selected', 'true');
      else tr.removeAttribute('aria-selected');
      tr.tabIndex = on ? 0 : -1;
      for (const td of tr.children) td.classList.remove('cellsel');
      if (on) tr.children[this.selectedCol]?.classList.add('cellsel');
    }
    this.trs.get(this.selectedId)?.scrollIntoView({ block: 'nearest' });
  }

  selected() { return this.selectedId ? this.index.get(this.selectedId) : null; }

  _activate(id) {
    const r = this.index.get(id);
    if (r) this.onActivate?.(r);
  }

  _key(e) {
    const ids = [...this.trs.keys()];
    const at = ids.indexOf(this.selectedId);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const next = at < 0 ? 0 : Math.max(0, Math.min(ids.length - 1, at + (e.key === 'ArrowDown' ? 1 : -1)));
      if (ids[next]) this.select(ids[next]);
      e.preventDefault();
    } else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      this.select(this.selectedId, this.selectedCol + (e.key === 'ArrowRight' ? 1 : -1));
      e.preventDefault();
    } else if (e.key === 'Home' || e.key === 'End') {
      if (ids.length) this.select(e.key === 'Home' ? ids[0] : ids.at(-1));
      e.preventDefault();
    } else if (e.key === 'Enter') {
      this._activate(this.selectedId);
      e.preventDefault();
    } else if ((e.ctrlKey || e.metaKey) && (e.key === 'c' || e.key === 'C')) {
      copyText(e.shiftKey ? this.rowText(this.selected()) : this.cellText());
      e.preventDefault();
    }
  }

  // -- copy / export ------------------------------------------------------

  cellText() {
    const r = this.selected();
    return r ? String(r.cells[this.selectedCol] ?? '') : '';
  }

  rowText(r) {
    return r ? r.cells.map(c => (c === null || c === undefined ? '' : String(c))).join('\t') : '';
  }

  /** Everything on screen, header first, for CSV or the clipboard. */
  matrix() {
    return [this.columns.map(c => c.label), ...this.view().map(r => r.cells.map(c => c ?? ''))];
  }
}

const key = (row, k, i) => (row.sort && k in row.sort ? row.sort[k] : row.cells[i]);

function cmp(a, b) {
  const an = typeof a === 'number' ? a : Number(a);
  const bn = typeof b === 'number' ? b : Number(b);
  if (!Number.isNaN(an) && !Number.isNaN(bn) && a !== '' && b !== '') return an - bn;
  return String(a ?? '').localeCompare(String(b ?? ''), 'en');
}
