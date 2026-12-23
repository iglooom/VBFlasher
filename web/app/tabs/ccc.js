// Central config (CCC) tab, after the desktop CentralConfigTab.
//
// Reading the CCC puts the module into programming mode, loads an SBL into RAM
// and resets it afterwards; writing erases and reprograms the block. Both are
// behind dialogs that say so. Writing from the browser has not been proven on
// a real module, and the page says that until it has been.

import { el, field, button, hex3, spaced, download, copyText, localTime, fileStamp } from '../dom.js';
import * as backup from '../backup.js';

export const id = 'ccc';
export const title = 'Central config';

export const UNTESTED =
  'Writing from the browser has not been tested on a real module yet.';

const PENDING_KEY = 'cccPending';       // survives a reload, so Retry write is still there

const byte = n => n.toString(16).toUpperCase().padStart(2, '0');
const bytesOf = image => (image.match(/../g) ?? []).map(b => parseInt(b, 16));

export function create(ctx) {
  // ---- state ----------------------------------------------------------
  let locate = null;        // ccc_locate result for the current module
  let orig = null;          // image as read from the module / loaded
  let image = null;         // image after edits
  let fromTxid = null;      // module the image was read from, null for a file
  let source = 'nothing loaded';
  let cccId = null;
  let blocks = [];
  let problems = [];
  let lastBackup = null;
  const open = new Set();

  // ---- controls -------------------------------------------------------
  const defSel = el('select', { id: 'cccdef' });
  const defNote = el('span', { id: 'cccdefnote', class: 'note' });
  const filter = el('input', {
    type: 'search', autocomplete: 'off',
    placeholder: 'filter: block / parameter / key (e.g. lane, camera, block 5)',
  });

  const readBtn = button('Read CCC from module…', readModule);
  const writeBtn = button('Write CCC to module…', write, { class: 'danger' });
  const loadBtn = button('Load As-Built XML / .bin…', loadFile);
  const saveXmlBtn = button('Save As-Built XML…', saveXml);
  const saveBinBtn = button('Save .bin…', saveBin);
  const rawBtn = button('Edit raw bytes…', editRaw);
  const revertBtn = button('Revert edits', revert);
  const backupBtn = button('Backups…', () => backup.openList(ctx, { kind: 'ccc', onLoad: loadBackup }));
  const retryBtn = button('Retry write', retry, { class: 'danger' });
  retryBtn.hidden = true;
  writeBtn.disabled = true;
  writeBtn.title = 'Read the CCC from the module or load a file first';

  const warnLine = el('p', { class: 'banner bad', text: UNTESTED });
  const pendingLine = el('p', { id: 'cccpending', class: 'banner bad', hidden: true });
  const info = el('p', {
    id: 'cccinfo',
    class: 'note',
    text: 'No CCC loaded. Read it from the BCM/IPC (SBL + RequestUpload of the 512-byte buffer) '
      + 'or load a UCDS As-Built XML.',
  });
  const tree = el('div', { class: 'tablewrap cfglist', role: 'tree', 'aria-label': 'Central configuration', tabindex: '0' });
  const hint = el('p', { class: 'hint' });

  const element = el('div', {},
    warnLine,
    pendingLine,
    el('div', { class: 'controls' },
      readBtn, writeBtn, retryBtn, loadBtn, saveXmlBtn, saveBinBtn, rawBtn, revertBtn, backupBtn),
    el('div', { class: 'controls' },
      field('CCF definition', defSel, { grow: true }), defNote),
    el('div', { class: 'controls' }, field('filter', filter, { grow: true })),
    info,
    tree,
    hint);

  hint.textContent = 'Reading loads a bootloader into the module\'s RAM and resets it afterwards. '
    + 'Writing erases and reprograms the configuration block; Stop is refused between erase and '
    + 'reset because a half-written module does not start.';

  // ---- definitions ----------------------------------------------------

  // onShow and readModule both want the list; load it once so a late reply
  // cannot replace the <select> after a guess has already chosen in it.
  let defsPromise = null;

  function loadDefs() {
    if (defsPromise) return defsPromise;
    defsPromise = ctx.compute('List CCF definitions', 'ccc_defs', {}).then(d => {
      if (!d) { defsPromise = null; return; }
      defSel.replaceChildren(...(d.defs ?? []).map(x => el('option', { value: x.id, text: x.label })));
      if (!d.defs?.length) defSel.replaceChildren(el('option', { value: '', text: 'no definitions' }));
    });
    return defsPromise;
  }

  async function guess() {
    if (!image) return;
    const d = await ctx.compute('Guess the CCF definition', 'ccc_guess', {
      image, model: null, year: null,
    });
    if (!d) return;
    if (d.id) {
      defSel.value = d.id;
      cccId = d.id;
      defNote.textContent = `guessed: ${d.reason}`;
      defNote.className = 'note ok';
    } else {
      defNote.textContent = `no definition guessed: ${d.reason} — pick one and VERIFY the fields.`;
      defNote.className = 'note warn';
    }
    await decode();
  }

  async function decode() {
    cccId = defSel.value || cccId;
    if (!image || !cccId) return;
    const d = await ctx.compute('Decode the CCC', 'ccc_decode', { cccId, image });
    if (!d) return;
    blocks = d.blocks ?? [];
    problems = d.problems ?? [];
    build();
    refresh();
  }

  // ---- the tree -------------------------------------------------------

  function build() {
    const frag = document.createDocumentFragment();
    for (const b of blocks) {
      const head = el('div', {
        class: 'cfghead', role: 'treeitem', 'aria-expanded': String(open.has(b.no)),
        'aria-label': `Block ${b.no}`,
      });
      head.tabIndex = -1;
      head.replaceChildren(
        el('span', { class: 'tw', text: open.has(b.no) ? '\u25BE' : '\u25B8', 'aria-hidden': 'true' }),
        el('span', { class: 'did mono', text: `B${b.no}` }),
        el('span', { class: 'nm', text: `block ${b.no} @ 0x${b.offset.toString(16).toUpperCase()}` }),
        el('span', { class: 'sz mono', text: `${b.length} B` }),
        el('span', { class: 'raw mono' }),
        el('span', { class: 'st' }),
        el('span', { class: 'acc note', text: `${b.fields?.length ?? 0} parameter(s)` }));
      const fieldsBox = el('div', { class: 'cfgfields', hidden: !open.has(b.no) });
      for (const f of b.fields ?? []) fieldsBox.append(fieldRow(b, f));
      frag.append(el('div', { class: 'cfgrow', 'data-block': String(b.no) }, head, fieldsBox));
    }
    tree.replaceChildren(frag);
    applyFilter();
  }

  function fieldRow(b, f) {
    let editor;
    if (f.enum?.length) {
      editor = el('select', { 'aria-label': f.name },
        f.enum.map(([v, label]) => el('option', { value: String(v), text: `${v}: ${label}` })));
      editor.value = String(f.raw);
      if (editor.value !== String(f.raw)) {
        editor.append(el('option', { value: String(f.raw), text: `${f.raw}: (not in the definition)` }));
        editor.value = String(f.raw);
      }
      editor.addEventListener('change', () => setField(b, f, Number(editor.value)));
    } else {
      editor = el('input', { type: 'number', min: '0', 'aria-label': f.name, value: String(f.raw) });
      editor.classList.add('short');
      editor.addEventListener('change', () => setField(b, f, Number(editor.value)));
    }
    return el('div', { class: 'cfgfield', 'data-field': String(f.i) },
      el('span', { class: 'nm', text: f.name || `field ${f.i}`, title: f.desc || f.name || '' }),
      el('span', { class: 'pos mono', text: f.position || '' }),
      el('span', { class: 'ed' }, editor),
      el('span', { class: 'rawv mono', text: `0x${Number(f.raw).toString(16).toUpperCase()}` }),
      el('span', { class: 'desc note', text: f.desc || '' }));
  }

  async function setField(b, f, value) {
    const d = await ctx.compute(`Set ${f.name}`, 'ccc_encode', {
      cccId, image, block: b.no, field: f.i, value,
    });
    if (!d) { await decode(); return; }
    image = d.image;
    await decode();
    ctx.status(`block ${b.no} ${f.name} → ${value} (checksum fixed, nothing written yet)`, 'warn');
  }

  function applyFilter() {
    const q = filter.value.trim().toLowerCase();
    let n = 0;
    for (const row of tree.children) {
      const b = blocks.find(x => String(x.no) === row.dataset.block);
      const hit = !q
        || `block ${b.no}`.includes(q)
        || (b.fields ?? []).some(f => (f.name || '').toLowerCase().includes(q)
          || (f.desc || '').toLowerCase().includes(q));
      row.hidden = !hit;
      if (hit) n++;
      if (q && hit) {
        row.querySelector('.cfgfields').hidden = false;
        row.querySelector('.cfghead').setAttribute('aria-expanded', 'true');
      }
    }
    hint.textContent = `${n} block(s) shown of ${blocks.length}. Reading loads a bootloader into `
      + 'the module\'s RAM and resets it afterwards; writing erases and reprograms the block, and '
      + 'Stop is refused between erase and reset because a half-written module does not start.';
  }

  function refresh() {
    if (!image) {
      writeBtn.disabled = true;
      return;
    }
    const b = bytesOf(image);
    const o = orig ? bytesOf(orig) : b;
    const nchg = b.reduce((a, v, i) => a + (v !== o[i] ? 1 : 0), 0);
    const vin = b.slice(11, 28).map(c => (c >= 0x20 && c < 0x7f ? String.fromCharCode(c) : '.')).join('');
    info.textContent = `CCC ${b.length} bytes · VIN '${vin}' · `
      + (problems.length ? problems.join('; ') : 'checksum OK')
      + (nchg ? ` · ${nchg} byte(s) modified` : '')
      + ` · source: ${source}`;
    info.className = problems.length ? 'note bad' : 'note';
    writeBtn.disabled = false;
    writeBtn.title = '';
    for (const row of tree.children) {
      const blk = blocks.find(x => String(x.no) === row.dataset.block);
      if (!blk) continue;
      const changed = b.slice(blk.offset, blk.offset + blk.length)
        .some((v, i) => v !== o[blk.offset + i]);
      row.classList.toggle('changed', changed);
      const st = row.querySelector('.st');
      st.textContent = changed ? 'MODIFIED' : '';
      st.className = `st${changed ? ' warn' : ' note'}`;
      row.querySelector('.raw').textContent =
        spaced(b.slice(blk.offset, blk.offset + Math.min(blk.length, 8)).map(byte).join(''))
        + (blk.length > 8 ? ' …' : '');
    }
  }

  // ---- read -----------------------------------------------------------

  async function readModule() {
    const m = ctx.moduleArg();
    const mod = ctx.module();
    if (!m) return ctx.status('No module selected. Pick one in the top bar.', 'bad');

    const loc = await ctx.run({
      label: `Locate the CCC in ${mod.short || mod.name}`,
      op: 'ccc_locate', args: { module: m }, quiet: true,
    });
    if (!loc) return undefined;
    locate = loc;

    const ok = await ctx.confirm({
      title: 'Read the central configuration',
      lead: `To read the CCC out of ${mod.name} the page has to put the module into programming `
        + 'mode, load a bootloader (SBL) into its RAM, start it, upload the 512-byte buffer and '
        + 'then reset the module.',
      rows: [
        ['Module', mod.name],
        ['F111', loc.hw ?? ctx.state.ident[mod.txid]?.F111 ?? null],
        ['Address', `0x${Number(loc.addr).toString(16).toUpperCase().padStart(8, '0')}`],
        ['SBL', loc.sbl?.name ?? '—'],
        ['Reset afterwards', 'yes, 11 01'],
      ],
      note: 'Nothing is erased or written. The module stops working for a few seconds and the '
        + 'car must not be moving.',
      confirmText: 'Read the CCC',
    });
    if (!ok) { ctx.status('CCC read cancelled; nothing was sent.', ''); return undefined; }

    const d = await ctx.run({
      label: `Read the CCC from ${mod.short || mod.name}`,
      op: 'ccc_read', args: { module: m, locate }, quiet: true,
      onEvent: ev => {
        if (ev?.kind === 'progress') {
          ctx.status(`${ev.stage}${ev.total ? `: ${ev.done} of ${ev.total}` : ''}…`, '');
        }
      },
    });
    if (!d) return undefined;
    image = d.image;
    orig = d.image;
    problems = d.problems ?? [];
    fromTxid = mod.txid;
    source = `read from ${mod.name}`;
    await storeBackup(mod);
    await loadDefs();
    await guess();
    ctx.status(`CCC read from ${mod.short || mod.name}`
      + (problems.length ? `, but: ${problems.join('; ')}` : ', checksum OK')
      + (lastBackup ? '; backup stored' : '; BACKUP NOT STORED'), problems.length ? 'warn' : 'ok');
    return undefined;
  }

  async function storeBackup(mod) {
    try {
      lastBackup = await backup.save({
        kind: 'ccc', txid: mod.txid, short: mod.short || mod.name, name: mod.name,
        f111: locate?.hw ?? ctx.state.ident[mod.txid]?.F111 ?? null,
        vin: bytesOf(image).slice(11, 28)
          .map(c => (c >= 0x20 && c < 0x7f ? String.fromCharCode(c) : '.')).join(''),
        image,
      });
      ctx.log.info(`backup stored: CCC of ${mod.name}, ${image.length / 2} bytes`);
    } catch (e) {
      lastBackup = null;
      ctx.log.error(`backup NOT stored: ${e.message} — writes will be refused`);
    }
  }

  // ---- write ----------------------------------------------------------

  async function write() {
    const m = ctx.moduleArg();
    const mod = ctx.module();
    if (!m) return ctx.status('No module selected. Pick one in the top bar.', 'bad');
    if (!image) return ctx.status('Read the CCC from the module or load a file first.', 'bad');
    if (problems.length) {
      await ctx.tell('Refusing to write an inconsistent CCC', problems.join('\n'),
        'Fix the image or read it again; a bad checksum will brick the module.');
      return undefined;
    }
    if (image === orig) return ctx.status('Nothing changed — nothing to write.', 'bad');
    if (fromTxid !== null && fromTxid !== mod.txid) {
      await ctx.tell('This image came from another module',
        `The image was read from 0x${hex3(fromTxid)} but ${mod.name} is 0x${hex3(mod.txid)}.`,
        'Read the CCC from this module first.');
      return undefined;
    }

    const rec = await backup.requireBackup(ctx, mod, 'ccc');
    if (!rec) return undefined;

    if (!locate) {
      const loc = await ctx.run({
        label: `Locate the CCC in ${mod.short || mod.name}`,
        op: 'ccc_locate', args: { module: m }, quiet: true,
      });
      if (!loc) return undefined;
      locate = loc;
    }

    const plan = await ctx.compute('Plan the CCC write', 'ccc_plan', {
      module: { txid: mod.txid, rxid: mod.rxid },
      locate, orig, image, fromTxid,
    });
    if (!plan) return undefined;

    const lines = (plan.diff ?? []).map(d =>
      `0x${Number(d.offset).toString(16).toUpperCase().padStart(3, '0')}`
      + (d.f106 !== null && d.f106 !== undefined ? ` F106[${d.f106}]` : '')
      + `: ${byte(d.old)} -> ${byte(d.new)}`
      + (fieldAt(d.offset) ? `   ${fieldAt(d.offset)}` : ''));

    const ok = await ctx.confirm({
      title: 'Write central configuration',
      lead: `Write the CCC to ${mod.name}? ${plan.diff.length} byte(s) change.`,
      rows: [
        ['Module', mod.name],
        ['F111', plan.locate?.hw ?? locate.hw ?? null],
        ['Address', `0x${Number(plan.locate?.addr ?? locate.addr).toString(16).toUpperCase().padStart(8, '0')}`],
        ['Erase', `0x${Number(locate.eraseLen).toString(16).toUpperCase()}`],
        ['Sequence', 'programming session, SBL into RAM, erase, write, verify, reset'],
        ['Backup', `${backup.summary(rec)} ${source}`],
      ],
      diff: lines.join('\n'),
      extra: backup.backupRow(rec),
      note: `${UNTESTED} Stop is refused between erase and reset: a module interrupted there `
        + 'does not start again until it has been written in full.',
      ack: 'I have the backup and I accept that this has not been proven on a real module.',
      confirmText: 'Write the CCC',
      danger: true,
    });
    if (!ok) { ctx.status('CCC write cancelled; nothing was sent.', ''); return undefined; }

    savePending({ txid: mod.txid, short: mod.short || mod.name, plan, when: new Date().toISOString() });
    await doWrite(mod, m, plan);
    return undefined;
  }

  function fieldAt(offset) {
    for (const b of blocks) {
      if (offset < b.offset || offset >= b.offset + b.length) continue;
      const f = (b.fields ?? []).find(x => (x.position || '').startsWith(String(offset - b.offset)));
      return f ? `${f.name} (block ${b.no})` : `block ${b.no}`;
    }
    return '';
  }

  /** Stop must not land between erase and reset. */
  let critical = false;
  const stopBtn = () => document.getElementById('stop');

  async function doWrite(mod, m, plan) {
    const d = await ctx.run({
      label: `Write the CCC to ${mod.short || mod.name}`,
      op: 'ccc_write', args: { module: m, plan },
      write: true, quiet: true,
      onEvent: ev => {
        if (ev?.kind !== 'progress') return;
        if (ev.stage === 'erase') {
          critical = true;
          stopBtn().disabled = true;
          stopBtn().title = 'Stop is refused between erase and reset';
        }
        if (ev.stage === 'reset') {
          critical = false;
          stopBtn().title = '';
        }
        ctx.status(`${ev.stage}${ev.total ? `: ${ev.done} of ${ev.total}` : ''}…`,
          critical ? 'warn' : '');
      },
    });
    critical = false;
    stopBtn().title = '';
    if (!d) {
      retryBtn.hidden = false;
      ctx.status('The CCC write FAILED. The module may hold half of the new configuration and '
        + 'must be written again before it is used. The image is still here — press "Retry write".',
      'bad');
      await ctx.tell('The CCC write failed',
        'The module may hold a half-written configuration and must be written again before the '
        + 'car is used.',
        'The image and the backup are still stored in this browser. "Retry write" is also there '
        + 'after a page reload.');
      return;
    }
    clearPending();
    retryBtn.hidden = true;
    orig = image;
    source = `written to ${mod.name}`;
    refresh();
    ctx.status('CCC written. The module was reset; check that it behaves before driving.', 'ok');
  }

  async function retry() {
    const p = pending();
    const mod = ctx.module();
    const m = ctx.moduleArg();
    if (!p || !m) return ctx.status('Nothing to retry.', 'bad');
    if (p.txid !== mod.txid) {
      return ctx.status(`The unfinished write was for ${p.short} (0x${hex3(p.txid)}); `
        + 'select that module first.', 'bad');
    }
    const ok = await ctx.confirm({
      title: 'Retry the unfinished CCC write',
      lead: `A write to ${p.short} started at ${localTime(p.when).slice(11)} did not finish.`,
      rows: [['Module', mod.name], ['Bytes', String(p.plan?.diff?.length ?? 0)]],
      note: `${UNTESTED} The module must be written in full before it is used.`,
      confirmText: 'Write it again',
      danger: true,
    });
    if (!ok) return undefined;
    await doWrite(mod, m, p.plan);
    return undefined;
  }

  const pending = () => ctx.settings.get(PENDING_KEY, null);
  const savePending = p => { ctx.settings.set(PENDING_KEY, p); showPending(); };
  const clearPending = () => { ctx.settings.set(PENDING_KEY, null); showPending(); };

  /** A pending write must stay visible in the tab, not only in the status line. */
  function showPending() {
    const p = pending();
    retryBtn.hidden = !p;
    pendingLine.hidden = !p;
    if (p) {
      pendingLine.textContent = `An unfinished CCC write to ${p.short} from `
        + `${localTime(p.when)} did not complete. The module must be written `
        + 'again before it is used — select it and press "Retry write".';
    }
  }

  // ---- files ----------------------------------------------------------

  async function saveXml() {
    if (!image) return ctx.status('Nothing to save.', 'bad');
    const d = await ctx.compute('Build the As-Built XML', 'xml_asbuilt_save', {
      image, vin: bytesOf(image).slice(11, 28)
        .map(c => (c >= 0x20 && c < 0x7f ? String.fromCharCode(c) : '')).join(''),
    });
    if (!d) return undefined;
    const stamp = fileStamp();
    download(`CCC-${ctx.module()?.short ?? 'ECU'}-${stamp}.xml`, d.text, 'application/xml');
    ctx.status('Saved the CCC as a UCDS As-Built XML.', 'ok');
    return undefined;
  }

  function saveBin() {
    if (!image) return ctx.status('Nothing to save.', 'bad');
    const stamp = fileStamp();
    const bin = new Uint8Array(bytesOf(image));
    const url = URL.createObjectURL(new Blob([bin], { type: 'application/octet-stream' }));
    const a = el('a', { href: url, download: `CCC-${ctx.module()?.short ?? 'ECU'}-${stamp}.bin` });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
    ctx.status(`Saved ${bin.length} bytes as .bin.`, 'ok');
    return undefined;
  }

  async function loadFile() {
    const f = await pickFile('.xml,.bin');
    if (!f) return undefined;
    if (/\.bin$/i.test(f.name)) {
      const buf = new Uint8Array(await f.arrayBuffer());
      image = [...buf].map(byte).join('');
      orig = image;
      fromTxid = null;
      source = `loaded file ${f.name} (not a fresh module read)`;
    } else {
      const d = await ctx.compute('Read the As-Built XML', 'xml_asbuilt_load', { text: await f.text() });
      if (!d) return undefined;
      image = d.image;
      orig = d.image;
      fromTxid = null;
      source = `loaded file ${f.name} (not a fresh module read)`;
      ctx.log.info(`As-Built XML loaded: VIN ${d.vin ?? '—'}`);
    }
    await loadDefs();
    await guess();
    ctx.status('Loaded into the editor. Nothing has been written; a write still needs a CCC read '
      + 'from this module in this session.', 'warn');
    return undefined;
  }

  function loadBackup(rec) {
    image = rec.image;
    orig = rec.image;
    fromTxid = rec.txid;
    source = `backup of ${localTime(rec.when)}`;
    loadDefs().then(guess);
    ctx.status(`Loaded the CCC backup of ${localTime(rec.when)} into the editor. `
      + 'Nothing has been written.', 'warn');
  }

  function pickFile(accept) {
    return new Promise(resolve => {
      const inp = el('input', { type: 'file', accept });
      inp.style.display = 'none';
      inp.addEventListener('change', () => { const f = inp.files?.[0] ?? null; inp.remove(); resolve(f); });
      inp.addEventListener('cancel', () => { inp.remove(); resolve(null); });
      document.body.append(inp);
      inp.click();
    });
  }

  async function editRaw() {
    if (!image) return ctx.status('Read or load a CCC first.', 'bad');
    const off = el('input', { type: 'text', value: '0x000', 'aria-label': 'offset' });
    off.classList.add('short');
    const val = el('input', { type: 'text', placeholder: 'hex bytes', 'aria-label': 'bytes' });
    val.classList.add('wide');
    const ok = await ctx.confirm({
      title: 'Edit raw CCC bytes',
      lead: 'The checksum is fixed for you after the change.',
      extra: el('p', { class: 'grp' }, el('span', { text: 'offset' }), off, el('span', { text: 'bytes' }), val),
      confirmText: 'Apply',
    });
    if (!ok) return undefined;
    const offset = parseInt(off.value.replace(/^0x/i, ''), 16);
    const hex = val.value.toUpperCase().replace(/[^0-9A-F]/g, '');
    if (!Number.isInteger(offset) || !hex || hex.length % 2) {
      return ctx.status('Enter a hex offset and whole hex bytes.', 'bad');
    }
    const d = await ctx.compute('Set raw bytes', 'ccc_encode', { image, offset, value: hex });
    if (!d) return undefined;
    image = d.image;
    ctx.log.info(`CCC raw edit: 0x${offset.toString(16).toUpperCase()} = ${spaced(hex)}`);
    await decode();
    ctx.status(`0x${offset.toString(16).toUpperCase()} set (checksum fixed, nothing written yet).`, 'warn');
    return undefined;
  }

  function revert() {
    if (!orig) return ctx.status('Nothing to revert.', '');
    image = orig;
    decode();
    ctx.status('Reverted to the image read from the module.', 'ok');
    return undefined;
  }

  // ---- events ---------------------------------------------------------

  tree.addEventListener('click', e => {
    const head = e.target.closest('.cfghead');
    if (!head || e.target.closest('.ed')) return;
    const row = head.parentElement;
    const no = Number(row.dataset.block);
    const box = row.querySelector('.cfgfields');
    box.hidden = !box.hidden;
    if (box.hidden) open.delete(no); else open.add(no);
    head.setAttribute('aria-expanded', String(!box.hidden));
    head.querySelector('.tw').textContent = box.hidden ? '\u25B8' : '\u25BE';
    head.focus();
  });

  tree.addEventListener('keydown', e => {
    const head = document.activeElement?.closest?.('.cfghead');
    if (!head) return;
    const row = head.parentElement;
    const move = dir => {
      let n = dir > 0 ? row.nextElementSibling : row.previousElementSibling;
      while (n && n.hidden) n = dir > 0 ? n.nextElementSibling : n.previousElementSibling;
      if (n) { n.querySelector('.cfghead').focus(); e.preventDefault(); }
    };
    if (e.key === 'ArrowDown') move(1);
    else if (e.key === 'ArrowUp') move(-1);
    else if (e.key === 'Enter' || e.key === ' ') { head.click(); e.preventDefault(); }
    else if ((e.ctrlKey || e.metaKey) && (e.key === 'c' || e.key === 'C')) {
      copyText(head.textContent.trim());
      e.preventDefault();
    }
  });

  defSel.addEventListener('change', decode);
  filter.addEventListener('input', applyFilter);
  ctx.on('busy', b => {
    for (const x of [readBtn, loadBtn, rawBtn, retryBtn]) x.disabled = b;
    writeBtn.disabled = b || !image;
    if (critical) stopBtn().disabled = true;
  });

  return {
    element,
    onShow() {
      showPending();
      loadDefs();
    },
  };
}
