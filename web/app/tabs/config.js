// Configuration tab, after the desktop DirectConfigTab.
//
// A definition can carry up to ~1522 DIDs, so the list is built as light row
// shells and filled when they scroll into view; the fields of a DID are built
// only when it is expanded.

import { el, field, button, hex4, spaced, download, copyText, localTime, fileStamp } from '../dom.js';
import * as backup from '../backup.js';

export const id = 'config';
export const title = 'Configuration';

const SESSIONS_RD = ['auto', 'none', '01', '03', '60', '40'];
const SESSIONS_WR = ['auto', '03', '60', '40', '01'];
const LEVELS = ['auto', 'none', '27 01', '27 03', '27 05', '27 11'];

const levelArg = t => (t === 'auto' ? 'auto' : t === 'none' ? null : parseInt(t.slice(3), 16));
const sessionArg = t => (t === 'auto' ? 'auto' : t === 'none' ? null : parseInt(t, 16));

const key = did => hex4(did);

export function create(ctx) {
  // ---- state ----------------------------------------------------------
  let def = null;            // the chosen definition descriptor
  let rows = [];             // cfg_load dids, in definition order
  let byDid = new Map();     // did -> row
  const orig = {};           // DIDHEX -> hex as last read from the module
  const cur = {};            // DIDHEX -> hex after edits
  const errors = {};         // DIDHEX -> why the read failed
  const fromFile = new Set();// DIDs whose value came from a file, not the module
  let decoded = {};          // DIDHEX -> [{i, raw, display}]
  let ident = {};            // identity DIDs of the module, after Identify
  const shells = new Map();  // did -> {root, head, fieldsBox, filled, open}
  const selected = new Set();
  let lastBackup = null;

  // ---- top controls ---------------------------------------------------
  const identLbl = el('span', { id: 'cfgident', class: 'note', text: 'not identified — press Identify (reads F110/F111/F113/F188)' });
  const model = el('input', { type: 'text', placeholder: 'C1MCA, C520, …', value: ctx.settings.get('cfgModel', ''), autocomplete: 'off' });
  model.classList.add('midw');
  const year = el('input', { type: 'number', min: '1996', max: '2035', placeholder: 'year', value: ctx.settings.get('cfgYear', '') });
  year.classList.add('short');
  const search = el('input', { id: 'cfgsearch', type: 'search', placeholder: 'search spec / model / acronym (e.g. 14G371, C520, IPMA)', autocomplete: 'off' });
  const defSel = el('select', { id: 'cfgdef' });
  const defNote = el('span', { id: 'cfgdefnote', class: 'note' });

  const view = el('select', { id: 'cfgview' }, [
    el('option', { value: 'all', text: 'all DIDs' }),
    el('option', { value: 'config', text: 'configuration only' }),
    el('option', { value: 'data', text: 'data only' }),
  ]);
  view.value = ctx.settings.get('cfgView', 'all');
  const filter = el('input', { id: 'cfgfilter', type: 'search', placeholder: 'filter: DID / name / field (e.g. batt, TPM, 40)', autocomplete: 'off' });

  const rdSess = sel(SESSIONS_RD, ctx.settings.get('cfgRdSess', 'auto'));
  const rdLvl = sel(LEVELS, ctx.settings.get('cfgRdLvl', 'auto'));
  const wrSess = sel(SESSIONS_WR, ctx.settings.get('cfgWrSess', 'auto'));
  const wrLvl = sel(LEVELS, ctx.settings.get('cfgWrLvl', 'auto'));

  const identBtn = button('Identify module', identify);
  const suggestBtn = button('Suggest definitions', suggest);
  const searchBtn = button('Search', doSearch);
  const readShownBtn = button('Read shown DIDs', () => read(shownDids()));
  const readSelBtn = button('Read selected', () => {
    if (!selected.size) return ctx.status('Select DID rows first (click a row, Ctrl+click to add).', 'bad');
    return read([...selected]);
  });
  const writeBtn = button('Write changed DIDs…', write, { class: 'danger' });
  const revertBtn = button('Revert edits', () => revert('all'));
  const revertOneBtn = button('Revert this DID', () => revert(focusedDid()));
  const rawBtn = button('Edit raw hex…', editRaw);
  const loadBtn = button('Load UCDS XML…', loadXml);
  const saveBtn = button('Save UCDS XML…', saveXml);
  const backupBtn = button('Backups…', () => backup.openList(ctx, { kind: 'config', onLoad: loadBackup }));

  const list = el('div', { class: 'tablewrap cfglist', role: 'tree', 'aria-label': 'Configuration DIDs', tabindex: '0' });
  const status = el('p', { class: 'hint' });

  const element = el('div', {},
    el('div', { class: 'controls' },
      identBtn, identLbl),
    el('div', { class: 'controls' },
      field('vehicle', model), field('year', year), suggestBtn,
      field('search', search, { grow: true }), searchBtn),
    el('div', { class: 'controls' },
      field('definition', defSel, { grow: true }), defNote),
    el('div', { class: 'controls' },
      field('show', view), field('filter', filter, { grow: true }),
      field('read: session', rdSess), field('unlock', rdLvl),
      field('write: session', wrSess), field('unlock', wrLvl)),
    el('div', { class: 'controls' },
      readShownBtn, readSelBtn, writeBtn, revertBtn, revertOneBtn, rawBtn,
      loadBtn, saveBtn, backupBtn),
    list,
    status);

  function sel(items, value) {
    const s = el('select', {}, items.map(t => el('option', { value: t, text: t })));
    s.value = items.includes(value) ? value : items[0];
    return s;
  }

  // ---- definitions ----------------------------------------------------

  async function identify() {
    const m = ctx.moduleArg();
    if (!m) return ctx.status('No module selected. Pick one in the top bar.', 'bad');
    const mod = ctx.module();
    const d = await ctx.run({
      label: `Identify ${mod.short || mod.name}`, op: 'ident', args: { module: m }, quiet: true,
    });
    if (!d) return undefined;
    if (!d.present) {
      identLbl.textContent = `${mod.name} did not answer.`;
      identLbl.className = 'note bad';
      return ctx.status(`${mod.name} did not answer the identity reads.`, 'bad');
    }
    ident = d.dids ?? {};
    ctx.state.ident[mod.txid] = ident;
    identLbl.textContent = ['F110', 'F111', 'F113', 'F188']
      .map(k => `${k}: ${ident[k] || '—'}`).join('   ');
    identLbl.className = 'note';
    ctx.status(`${mod.short || mod.name} identified.`, 'ok');
    await suggest();
    if (def && ctx.module()?.txid === mod.txid) {
      ctx.status(`${mod.short || mod.name} identified; using ${def.spec || def.label}`
        + (isExact(def) ? ', its exact definition.' : ', the closest definition. Verify it before writing.'),
      isExact(def) ? 'ok' : 'warn');
    }
    return undefined;
  }

  async function suggest() {
    const m = ctx.module();
    if (!m) return ctx.status('No module selected. Pick one in the top bar.', 'bad');
    remember();
    const d = await ctx.compute('Suggest definitions', 'cfg_candidates', {
      txid: m.txid,
      f110: ident.F110 ?? ident.F111 ?? null,
      f188: ident.F188 ?? null,              // own firmwares without F110 (GLFW-14C026: our IPC)
      model: model.value.trim() || null,
      year: year.value ? Number(year.value) : null,
    });
    if (d && ctx.module()?.txid === m.txid) await fillDefs(d.definitions, 'suggested');
    return undefined;
  }

  async function doSearch() {
    const m = ctx.module();
    const d = await ctx.compute('Search definitions', 'cfg_search', {
      text: search.value.trim(), txid: m?.txid ?? null,
    });
    if (d && ctx.module()?.txid === m?.txid) await fillDefs(d.definitions, 'found');
    return undefined;
  }

  async function fillDefs(defs, how) {
    defSel.replaceChildren(...(defs ?? []).map(d => {
      const o = el('option', {
        value: d.id,
        text: `${d.label}  — ${d.didCount} DIDs, ${d.configCount} config  [${d.match}]`,
      });
      o._def = d;
      return o;
    }));
    if (!defs?.length) {
      defSel.replaceChildren(el('option', { value: '', text: 'no definition matched' }));
      defNote.textContent = '';
      ctx.status('No definition matched. Try Search, or a different vehicle/year.', 'bad');
      return;
    }
    ctx.status(`${defs.length} definition(s) ${how}.`, 'ok');
    await loadDef();
  }

  const isExact = d => /exact/i.test(d.match || '');

  async function loadDef() {
    const opt = defSel.selectedOptions[0];
    def = opt?._def ?? null;
    if (!def) return;
    const wanted = def, exact = isExact(def);
    defNote.textContent = exact
      ? `matched: ${def.match}`
      : `matched: ${def.match} — VERIFY before writing: this is not an exact F110 match, `
        + 'the field layout may not be this module\'s.';
    defNote.className = exact ? 'note ok' : 'note warn';
    const d = await ctx.compute(`Load definition ${def.label}`, 'cfg_load', { defId: def.id });
    if (!d || def !== wanted) return;                 // another definition or module by now
    rows = d.dids ?? [];
    byDid = new Map(rows.map(r => [r.did, r]));
    build();
  }

  // ---- the list -------------------------------------------------------

  const io = new IntersectionObserver(entries => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      const did = Number(e.target.dataset.did);
      fillHead(did);
    }
  }, { root: list, rootMargin: '300px 0px' });

  function build() {
    io.disconnect();
    shells.clear();
    selected.clear();
    const frag = document.createDocumentFragment();
    for (const r of rows) {
      const head = el('div', {
        class: 'cfghead', role: 'treeitem', 'aria-expanded': 'false', 'aria-label': `DID ${key(r.did)}`,
      });
      head.tabIndex = -1;
      const fieldsBox = el('div', { class: 'cfgfields', hidden: true });
      const root = el('div', { class: 'cfgrow', 'data-did': String(r.did) }, head, fieldsBox);
      frag.append(root);
      shells.set(r.did, { root, head, fieldsBox, filled: false, open: false });
    }
    list.replaceChildren(frag);
    for (const s of shells.values()) io.observe(s.root);
    applyFilter();
  }

  function fillHead(did) {
    const s = shells.get(did);
    const r = byDid.get(did);
    if (!s || !r || s.filled) return;
    s.filled = true;
    const hex = cur[key(did)];
    s.head.replaceChildren(
      el('span', { class: 'tw', text: '\u25B8', 'aria-hidden': 'true' }),
      el('span', { class: 'did mono', text: key(did) }),
      el('span', { class: 'nm', text: r.name || '', title: r.name || '' }),
      el('span', { class: 'sz mono', text: r.size ? `${r.size} B` : '' }),
      el('span', { class: 'raw mono', text: hex ? spaced(hex) : (errors[key(did)] || '') }),
      el('span', { class: 'st' }),
      el('span', { class: 'acc note', text: access(r) }));
    paintHead(did);
  }

  const access = r => [r.config ? 'config' : 'data', r.writable ? 'writable' : 'read-only',
    r.rd ? `rd ${r.rd}` : null, r.wr ? `wr ${r.wr}` : null,
    r.wrSec ? `sec ${r.wrSec}` : null].filter(Boolean).join(' · ');

  function paintHead(did) {
    const s = shells.get(did);
    if (!s || !s.filled) return;
    const k = key(did);
    const changed = cur[k] !== undefined && cur[k] !== orig[k];
    const raw = s.head.querySelector('.raw');
    const st = s.head.querySelector('.st');
    raw.textContent = cur[k] ? spaced(cur[k]) : (errors[k] || '');
    raw.className = `raw mono${errors[k] && !cur[k] ? ' bad' : ''}`;
    const r = byDid.get(did);
    const lenBad = r?.size && cur[k] && cur[k].length / 2 !== r.size;
    st.textContent = lenBad ? `length ${cur[k].length / 2} ≠ definition ${r.size}`
      : changed ? 'MODIFIED' : fromFile.has(did) && cur[k] ? 'from file' : '';
    st.className = `st${lenBad ? ' bad' : changed ? ' warn' : ' note'}`;
    s.root.classList.toggle('changed', changed);
    s.root.classList.toggle('sel', selected.has(did));
    s.head.setAttribute('aria-selected', String(selected.has(did)));
  }

  function toggle(did, force) {
    const s = shells.get(did);
    if (!s) return;
    s.open = force === undefined ? !s.open : force;
    s.fieldsBox.hidden = !s.open;
    s.head.setAttribute('aria-expanded', String(s.open));
    const tw = s.head.querySelector('.tw');
    if (tw) tw.textContent = s.open ? '\u25BE' : '\u25B8';
    if (s.open) buildFields(did);
  }

  function buildFields(did) {
    const s = shells.get(did);
    const r = byDid.get(did);
    if (!s || !r) return;
    s.fieldsBox.replaceChildren();
    if (!r.fields?.length) {
      s.fieldsBox.append(el('div', { class: 'cfgfield note', text: 'no named fields in this definition' }));
      return;
    }
    for (const f of r.fields) s.fieldsBox.append(fieldRow(did, r, f));
    paintFields(did);
  }

  function fieldRow(did, r, f) {
    const k = key(did);
    const editable = f.editable !== false && r.writable !== false;
    let editor;
    if (!editable) {
      editor = el('span', { class: 'ro note', text: 'read-only' });
    } else if (f.enum?.length) {
      editor = el('select', { 'aria-label': f.name },
        f.enum.map(([v, label]) => el('option', { value: String(v), text: `${v}: ${label}` })));
      editor.addEventListener('change', () => encode(did, f, Number(editor.value), 'raw'));
    } else if (/char|text|str|ascii/i.test(f.type || '')) {
      editor = el('input', { type: 'text', 'aria-label': f.name });
      editor.addEventListener('change', () => encode(did, f, editor.value, 'text'));
    } else {
      editor = el('input', { type: 'number', 'aria-label': f.name });
      editor.classList.add('short');
      editor.addEventListener('change', () => encode(did, f, Number(editor.value), 'raw'));
    }
    const row = el('div', { class: 'cfgfield', 'data-field': String(f.i) },
      el('span', { class: 'nm', text: f.name || `field ${f.i}`, title: f.desc || f.name || '' }),
      el('span', { class: 'pos mono', text: f.position || '' }),
      el('span', { class: 'ed' }, editor),
      el('span', { class: 'rawv mono' }),
      el('span', { class: 'desc note', text: [f.units, f.desc].filter(Boolean).join(' — ') }));
    row._editor = editable ? editor : null;
    return row;
  }

  function paintFields(did) {
    const s = shells.get(did);
    if (!s?.open) return;
    const k = key(did);
    const dec = decoded[k] ?? [];
    for (const row of s.fieldsBox.children) {
      const i = Number(row.dataset.field);
      const d = dec.find(x => x.i === i);
      const rawv = row.querySelector('.rawv');
      if (!d) {
        if (rawv) rawv.textContent = cur[k] ? '' : '(not read)';
        continue;
      }
      rawv.textContent = `0x${Number(d.raw).toString(16).toUpperCase()}`;
      const ed = row._editor;
      if (!ed) continue;
      if (ed.tagName === 'SELECT') {
        ed.value = String(d.raw);
        if (ed.value !== String(d.raw)) {
          ed.append(el('option', { value: String(d.raw), text: `${d.raw}: (not in the definition)` }));
          ed.value = String(d.raw);
        }
      } else if (ed.type === 'number') {
        ed.value = String(d.raw);
      } else {
        ed.value = d.display ?? '';
      }
    }
  }

  async function encode(did, f, value, form) {
    const k = key(did);
    const hex = cur[k];
    if (!hex) {
      ctx.status(`DID ${k} has not been read yet; read it before editing.`, 'bad');
      return;
    }
    const d = await ctx.compute(`Encode ${k} ${f.name}`, 'cfg_encode', {
      defId: def?.id, did, hex, field: f.i, value, form,
    });
    if (!d) { await decodeSome([did]); return; }    // put the editor back
    cur[k] = d.hex;
    await decodeSome([did]);
    paintHead(did);
    ctx.status(`${k} ${f.name} → ${spaced(d.hex)} (not written yet)`, 'warn');
  }

  async function decodeSome(dids) {
    if (!def || !dids.length) return;
    const values = {};
    for (const d of dids) if (cur[key(d)]) values[key(d)] = cur[key(d)];
    if (!Object.keys(values).length) return;
    const out = await ctx.compute('Decode', 'cfg_decode', { defId: def.id, values });
    if (!out) return;
    for (const [k, v] of Object.entries(out)) if (k !== 'ms') decoded[k] = v;
    for (const d of dids) { paintHead(d); paintFields(d); }
  }

  // ---- filter ---------------------------------------------------------

  function applyFilter() {
    const q = filter.value.trim().toLowerCase();
    const want = view.value;
    let n = 0;
    for (const r of rows) {
      const s = shells.get(r.did);
      if (!s) continue;
      const kindOk = want === 'all' || (want === 'config' ? r.config : !r.config);
      const textOk = !q
        || key(r.did).toLowerCase().includes(q)
        || (r.name || '').toLowerCase().includes(q)
        || (r.fields ?? []).some(f => (f.name || '').toLowerCase().includes(q));
      const show = kindOk && textOk;
      s.root.hidden = !show;
      if (show) n++;
    }
    status.textContent = `${n} DID(s) shown of ${rows.length}; definition `
      + `${def ? def.label : 'none'}. Click a row to expand it; Ctrl+click adds to the selection. `
      + 'Changed values are highlighted and nothing is sent until "Write changed DIDs".';
  }

  const shownDids = () => rows.filter(r => !shells.get(r.did)?.root.hidden).map(r => r.did);
  const focusedDid = () => {
    const h = document.activeElement?.closest?.('.cfgrow');
    return h ? Number(h.dataset.did) : (selected.size === 1 ? [...selected][0] : null);
  };

  // ---- read / write ---------------------------------------------------

  function remember() {
    ctx.settings.set('cfgModel', model.value.trim());
    ctx.settings.set('cfgYear', year.value);
    ctx.settings.set('cfgView', view.value);
    ctx.settings.set('cfgRdSess', rdSess.value);
    ctx.settings.set('cfgRdLvl', rdLvl.value);
    ctx.settings.set('cfgWrSess', wrSess.value);
    ctx.settings.set('cfgWrLvl', wrLvl.value);
  }

  async function read(dids) {
    const m = ctx.moduleArg();
    if (!m) return ctx.status('No module selected. Pick one in the top bar.', 'bad');
    if (!def) return ctx.status('Choose a definition first (Suggest or Search).', 'bad');
    if (!dids.length) return ctx.status('Nothing to read: the filter hides every DID.', 'bad');
    remember();
    const mod = ctx.module();
    const got = [];
    const d = await ctx.run({
      label: `Read ${dids.length} DID(s) from ${mod.short || mod.name}`,
      op: 'cfg_read',
      args: {
        module: m, defId: def.id, dids,
        session: sessionArg(rdSess.value), level: levelArg(rdLvl.value),
      },
      quiet: true,
      onEvent: ev => {
        if (ev?.kind !== 'cfg') return;
        const k = key(ev.did);
        if (ev.hex) {
          orig[k] = ev.hex;
          cur[k] = ev.hex;
          delete errors[k];
          fromFile.delete(ev.did);
          got.push(ev.did);
        } else {
          errors[k] = ev.error || 'no response';
        }
        paintHead(ev.did);
      },
    });
    if (!d) return undefined;
    await decodeSome(got);
    await storeBackup(mod, d);
    ctx.status(`${mod.short || mod.name}: read ${d.ok} of ${d.total} DID(s)`
      + (d.stopped ? ' — stopped early' : '') + (lastBackup ? '; backup stored' : ''),
    d.ok ? 'ok' : 'bad');
    return undefined;
  }

  async function storeBackup(mod, d) {
    const values = {};
    for (const [k, v] of Object.entries(orig)) values[k] = v;
    if (!Object.keys(values).length) return;
    try {
      lastBackup = await backup.save({
        kind: 'config', txid: mod.txid, short: mod.short || mod.name, name: mod.name,
        f111: d?.ident ?? ident.F111 ?? null, vin: ident.F190 ?? null,
        defId: def?.id ?? null, values,
      });
      ctx.log.info(`backup stored: ${Object.keys(values).length} DID(s) from ${mod.name}`);
    } catch (e) {
      lastBackup = null;
      ctx.log.error(`backup NOT stored: ${e.message} — writes will be refused`);
    }
  }

  function changedDids() {
    return rows.map(r => r.did).filter(d => cur[key(d)] !== undefined && cur[key(d)] !== orig[key(d)]);
  }

  async function write() {
    const m = ctx.moduleArg();
    const mod = ctx.module();
    if (!m) return ctx.status('No module selected. Pick one in the top bar.', 'bad');
    const ch = changedDids();
    if (!ch.length) return ctx.status('Nothing changed.', 'bad');

    const rec = await backup.requireBackup(ctx, mod, 'config');
    if (!rec) return undefined;

    remember();
    const plan = await ctx.compute('Plan the write', 'cfg_plan', {
      module: { txid: mod.txid, rxid: mod.rxid },
      defId: def?.id ?? null,
      orig, cur,
      session: sessionArg(wrSess.value), level: levelArg(wrLvl.value),
    });
    if (!plan) return undefined;

    // Which named fields actually move, so the dialog is readable.
    const before = {};
    for (const d of ch) if (orig[key(d)]) before[key(d)] = orig[key(d)];
    const decOld = Object.keys(before).length
      ? await ctx.compute('Decode the old values', 'cfg_decode', { defId: def.id, values: before })
      : {};
    const lines = [];
    for (const g of plan.groups) {
      for (const it of g.items) {
        const k = key(it.did);
        const r = byDid.get(it.did);
        const names = (r?.fields ?? [])
          .filter(f => (decOld?.[k]?.find(x => x.i === f.i)?.raw)
            !== (decoded[k]?.find(x => x.i === f.i)?.raw))
          .map(f => f.name)
          .slice(0, 4);
        lines.push(`${k} ${r?.name ?? ''}`.trim());
        lines.push(`    old ${spaced(it.old) || '(not read)'}`);
        lines.push(`    new ${spaced(it.new)}${names.length ? `   [${names.join(', ')}]` : ''}`);
      }
    }
    const notRead = ch.filter(d => !orig[key(d)]);
    const warn = [...(plan.warnings ?? [])];
    if (notRead.length) {
      warn.push(`${notRead.length} DID(s) were not read from this module first; their values `
        + 'come from a file.');
    }

    const ok = await ctx.confirm({
      title: 'Write configuration',
      lead: `Write ${ch.length} DID(s) to ${mod.name} on `
        + `${ctx.state.busOverride ? `${ctx.state.busOverride} (override)` : mod.bus}?`,
      rows: [
        ['Module', mod.name],
        ['CAN id', `0x${mod.txid.toString(16).toUpperCase()}`],
        ['F111', ident.F111 ?? ctx.state.ident[mod.txid]?.F111 ?? null],
        ['Definition', def ? `${def.label}  [${def.match}]` : 'none'],
        ['Groups', plan.groups.map(g => `session ${g.session ?? 'none'} / unlock ${g.level ?? 'none'}`).join('; ')],
      ],
      diff: lines.join('\n'),
      extra: backup.backupRow(rec),
      note: warn.length ? warn.join(' ') : null,
      confirmText: `Write ${ch.length} DID(s)`,
      danger: true,
    });
    if (!ok) { ctx.status('Write cancelled; nothing was sent.', ''); return undefined; }

    const results = [];
    const d = await ctx.run({
      label: `Write ${ch.length} DID(s) to ${mod.short || mod.name}`,
      op: 'cfg_write',
      args: { module: m, plan },
      write: true,
      quiet: true,
      onEvent: ev => {
        if (ev?.kind !== 'cfgw') return;
        results.push(ev);
        const k = key(ev.did);
        if (ev.readback) {
          orig[k] = ev.readback;
          if (!ev.match) cur[k] = ev.readback;
        }
        paintHead(ev.did);
        ctx.log.info(`${ev.ok ? 'OK  ' : 'FAIL'} 2E ${k} -> ${ev.reply}; `
          + `read-back ${ev.readback ? spaced(ev.readback) : '(none)'} ${ev.match ? '✓' : '✗ MISMATCH'}`);
      },
    });
    if (!d) return undefined;
    await decodeSome(results.map(r => r.did));

    const bad = results.filter(r => !r.ok || !r.match);
    if (bad.length) {
      ctx.status(`${results.length - bad.length} of ${results.length} DID(s) written and verified; `
        + `${bad.length} failed: ${bad.map(b => key(b.did)).join(', ')}. The module is in a mixed `
        + 'state — check it before driving.', 'bad');
      await ctx.tell('Some writes did not verify',
        bad.map(b => `${key(b.did)}: ${b.reply}${b.match ? '' : ' (read-back differs)'}`).join('\n'),
        'The read-back values are now shown in the list. Fix them, or reload the backup and write again.');
      return undefined;
    }
    ctx.status(`${results.length} DID(s) written and verified.`, 'ok');
    await offerReset(mod, m);
    return undefined;
  }

  async function offerReset(mod, m) {
    const ok = await ctx.confirm({
      title: 'Reset the module?',
      lead: 'Most modules apply configuration only after a reset.',
      rows: [['Module', mod.name], ['Request', '11 01 hard reset']],
      note: 'The module stops answering for a few seconds. Do not do this while the car is moving.',
      confirmText: 'Reset it',
    });
    if (!ok) { ctx.status('Written. Reset the module yourself to apply it.', 'ok'); return; }
    const d = await ctx.run({
      label: `Reset ${mod.short || mod.name}`, op: 'reset', args: { module: m, mode: 1 },
      write: true, quiet: true,
    });
    if (d) ctx.status(`Written and ${mod.short || mod.name} reset.`, 'ok');
  }

  function revert(did) {
    if (did === null) { ctx.status('Select a DID row first.', 'bad'); return; }
    const targets = did === 'all' ? rows.map(r => r.did) : [did];
    let n = 0;
    for (const d of targets) {
      const k = key(d);
      if (cur[k] === undefined || cur[k] === orig[k]) continue;
      if (orig[k] === undefined) delete cur[k];
      else cur[k] = orig[k];
      n++;
      paintHead(d);
    }
    if (!n) { ctx.status('Nothing to revert.', ''); return; }
    decodeSome(targets);
    ctx.status(`Reverted ${n} DID(s) to the values read from the module.`, 'ok');
  }

  async function editRaw() {
    const did = focusedDid();
    if (did === null) return ctx.status('Select a DID row first.', 'bad');
    const k = key(did);
    const input = el('input', { type: 'text', value: cur[k] ?? '', 'aria-label': 'raw hex' });
    input.classList.add('wide');
    const ok = await ctx.confirm({
      title: `Raw hex of DID ${k}`,
      lead: `${byDid.get(did)?.name ?? ''} — ${byDid.get(did)?.size ?? '?'} byte(s) in the definition.`,
      extra: el('p', { class: 'grp' }, input),
      note: 'This replaces the whole DID. Nothing is sent until "Write changed DIDs".',
      confirmText: 'Use these bytes',
    });
    if (!ok) return undefined;
    const hex = input.value.toUpperCase().replace(/[^0-9A-F]/g, '');
    if (!hex || hex.length % 2) return ctx.status(`${input.value}: not whole hex bytes.`, 'bad');
    cur[k] = hex;
    await decodeSome([did]);
    paintHead(did);
    ctx.status(`${k} set to ${spaced(hex)} (not written yet).`, 'warn');
    return undefined;
  }

  // ---- files ----------------------------------------------------------

  async function saveXml() {
    const mod = ctx.module();
    if (!Object.keys(cur).length) return ctx.status('Nothing to save: read some DIDs first.', 'bad');
    const d = await ctx.compute('Build the XML', 'xml_direct_save', {
      short: mod?.short ?? 'ECU',
      values: cur,
      vin: ident.F190 ?? null,
      model: model.value.trim() || null,
      year: year.value ? Number(year.value) : null,
    });
    if (!d) return undefined;
    const stamp = fileStamp();
    download(`${mod?.short ?? 'ECU'}-direct-${stamp}.xml`, d.text, 'application/xml');
    ctx.status(`Saved ${Object.keys(cur).length} DID(s) as UCDS Direct XML.`, 'ok');
    return undefined;
  }

  async function loadXml() {
    const text = await pickText('.xml');
    if (text === null) return undefined;
    const d = await ctx.compute('Read the XML', 'xml_direct_load', { text });
    if (!d) return undefined;
    let n = 0;
    for (const [k, hex] of Object.entries(d.values ?? {})) {
      const kk = k.toUpperCase();
      cur[kk] = hex;
      fromFile.add(parseInt(kk, 16));
      n++;
    }
    await decodeSome(Object.keys(d.values ?? {}).map(k => parseInt(k, 16)));
    for (const did of byDid.keys()) paintHead(did);
    ctx.status(`Loaded ${n} DID(s) from the file into the editor. Nothing has been written; `
      + 'press "Write changed DIDs" when you have checked them.', 'warn');
    ctx.log.info(`UCDS Direct XML loaded: ${n} DID(s)`
      + (d.attrs ? ` (${Object.entries(d.attrs).map(([a, b]) => `${a}=${b}`).join(' ')})` : ''));
    return undefined;
  }

  function loadBackup(rec) {
    let n = 0;
    for (const [k, hex] of Object.entries(rec.values ?? {})) {
      cur[k] = hex;
      fromFile.add(parseInt(k, 16));
      n++;
    }
    decodeSome(Object.keys(rec.values ?? {}).map(k => parseInt(k, 16)));
    for (const did of byDid.keys()) paintHead(did);
    ctx.status(`Loaded ${n} DID(s) from the backup of ${localTime(rec.when)} into the editor. `
      + 'Nothing has been written.', 'warn');
  }

  function pickText(accept) {
    return new Promise(resolve => {
      const inp = el('input', { type: 'file', accept });
      inp.style.display = 'none';
      inp.addEventListener('change', async () => {
        const f = inp.files?.[0];
        inp.remove();
        resolve(f ? await f.text() : null);
      });
      inp.addEventListener('cancel', () => { inp.remove(); resolve(null); });
      document.body.append(inp);
      inp.click();
    });
  }

  // ---- events ---------------------------------------------------------

  list.addEventListener('click', e => {
    const head = e.target.closest('.cfghead');
    if (!head || e.target.closest('.ed')) return;
    const did = Number(head.parentElement.dataset.did);
    if (e.ctrlKey || e.metaKey) {
      if (selected.has(did)) selected.delete(did);
      else selected.add(did);
    } else {
      const only = selected.size === 1 && selected.has(did);
      for (const d of selected) { selected.delete(d); paintHead(d); }
      if (!only) selected.add(did);
      toggle(did);
    }
    head.focus();
    paintHead(did);
  });

  list.addEventListener('keydown', e => {
    const head = document.activeElement?.closest?.('.cfghead');
    if (!head) return;
    const row = head.parentElement;
    const did = Number(row.dataset.did);
    const move = dir => {
      let n = dir > 0 ? row.nextElementSibling : row.previousElementSibling;
      while (n && n.hidden) n = dir > 0 ? n.nextElementSibling : n.previousElementSibling;
      if (!n) return;
      fillHead(Number(n.dataset.did));
      n.querySelector('.cfghead').focus();
      e.preventDefault();
    };
    if (e.key === 'ArrowDown') move(1);
    else if (e.key === 'ArrowUp') move(-1);
    else if (e.key === 'ArrowRight') { toggle(did, true); e.preventDefault(); }
    else if (e.key === 'ArrowLeft') { toggle(did, false); e.preventDefault(); }
    else if (e.key === 'Enter' || e.key === ' ') { toggle(did); e.preventDefault(); }
    else if ((e.ctrlKey || e.metaKey) && (e.key === 'c' || e.key === 'C')) {
      copyText(`${key(did)}\t${byDid.get(did)?.name ?? ''}\t${cur[key(did)] ?? ''}`);
      e.preventDefault();
    }
  });

  defSel.addEventListener('change', loadDef);
  filter.addEventListener('input', applyFilter);
  view.addEventListener('change', () => { ctx.settings.set('cfgView', view.value); applyFilter(); });
  search.addEventListener('keydown', e => { if (e.key === 'Enter') { doSearch(); e.preventDefault(); } });
  ctx.on('busy', b => {
    for (const x of [identBtn, suggestBtn, searchBtn, readShownBtn, readSelBtn, writeBtn, rawBtn]) {
      x.disabled = b;
    }
  });
  // Values, edits and the definition belong to one module: put them aside when
  // another is picked, or its backup and its writes would contain them.
  let shownTx = null;
  const aside = new Map();                 // txid -> what swapModule() saved
  const refill = (o, from) => { for (const k of Object.keys(o)) delete o[k]; Object.assign(o, from); };

  function swapModule(txid) {
    aside.set(shownTx, {
      orig: { ...orig }, cur: { ...cur }, errors: { ...errors }, fromFile: [...fromFile],
      decoded, def, rows, lastBackup, options: [...defSel.children], defId: defSel.value,
      note: defNote.textContent, noteClass: defNote.className,
    });
    const s = aside.get(txid);
    shownTx = txid;
    refill(orig, s?.orig);
    refill(cur, s?.cur);
    refill(errors, s?.errors);
    fromFile.clear();
    for (const d of s?.fromFile ?? []) fromFile.add(d);
    decoded = s?.decoded ?? {};
    def = s?.def ?? null;
    rows = s?.rows ?? [];
    byDid = new Map(rows.map(r => [r.did, r]));
    lastBackup = s?.lastBackup ?? null;
    defSel.replaceChildren(...(s?.options ?? []));
    defSel.value = s?.defId ?? '';
    defNote.textContent = s?.note ?? '';
    defNote.className = s?.noteClass ?? 'note';
    build();
  }

  ctx.on('module', m => {
    if ((m?.txid ?? null) !== shownTx) swapModule(m?.txid ?? null);
    ident = {};
    identLbl.textContent = 'not identified — press Identify (reads F110/F111/F113/F188)';
    identLbl.className = 'note';
  });

  applyFilter();
  return { element };
}
