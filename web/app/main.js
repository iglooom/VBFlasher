// Page shell: adapter, bus wiring, module picker, Stop, job state, tab host.
//
// Tabs are plugged in as modules; see tabs/README.md for the interface. Only
// finished tabs are listed here, so nothing half-built is ever on screen.

import { $, el, hex3, bytesText, copyText } from './dom.js';
import { Rpc, RpcError, workerUrl, CODE_TEXT } from './rpc.js';
import { settings, Bus, BUS_PINS } from './state.js';
import { LogPanel } from './log.js';
import { confirmDialog, tellDialog } from './dialog.js';
import { browserProblem, liveEnv } from './caps.js';

import * as modulesTab from './tabs/modules.js';
import * as dtcTab from './tabs/dtc.js';
import * as didsTab from './tabs/dids.js';
import * as configTab from './tabs/config.js';
import * as cccTab from './tabs/ccc.js';
import * as filesTab from './tabs/files.js';

const TABS = [modulesTab, dtcTab, didsTab, configTab, cccTab, filesTab];

const MOCK = new URLSearchParams(location.search).has('mock');

const ADAPTER_NAME = { stn: 'ELS27 / OBDLink', gsusb: 'gs_usb', mock: 'Mock adapter' };

const state = {
  connected: false,
  adapter: null,          // what is actually open
  name: '',
  detail: '',
  buses: [],
  maxRequest: null,
  busOverride: settings.get('busOverride', '') || '',
  modules: [],
  txid: settings.get('module', 0x726),
  customTx: settings.get('customTx', ''),
  defs: null,             // {bytes, cached} once loaded
  ident: {},              // txid -> identity DIDs, filled by a modules scan
  busy: false,
  job: '',
};

const bus = new Bus();
let log;
let rpc;
let activeTab = null;
const panels = new Map();

// ---------------------------------------------------------------- status

function status(text, cls = '') {
  const o = $('result');
  o.textContent = text;
  o.className = `result ${cls}`;
}

function setJob(text) {
  state.job = text;
  $('job').textContent = text;
  $('stop').disabled = !text;
}

function setBusy(b) {
  state.busy = b;
  bus.emit('busy', b);
  syncTopBar();
}

function syncTopBar() {
  const live = state.connected;
  $('connect').disabled = state.busy || live || Boolean(capProblemFatal);
  $('disconnect').disabled = state.busy || !live;
  $('adapter').disabled = state.busy || live;
  $('busoverride').disabled = state.busy;
  // Offer only what this adapter reaches; before connecting that is unknown.
  for (const o of $('busoverride').options) {
    o.disabled = live && o.value !== '' && !state.buses.includes(o.value);
  }
  $('ident').disabled = state.busy || !live;
  // A running job belongs to the module it was started for.
  for (const id of ['module', 'modsearch', 'customtx']) $(id).disabled = state.busy;
  $('defsload').disabled = state.busy || Boolean(state.defs);
  const chip = $('conn');
  chip.textContent = live
    ? `${state.name || ADAPTER_NAME[state.adapter] || 'adapter'} — ${state.buses.join(', ') || 'no bus'}`
    : 'Not connected';
  chip.className = `chip ${live ? 'ok' : ''}`;
  chip.title = live ? state.detail || '' : 'Choose an adapter and press Connect.';
  syncModuleNote();
}

// ---------------------------------------------------------------- modules

/** Reachability for a module's bus. null = fine, otherwise why not. */
function reach(bus_) {
  if (!state.connected) return null;                 // unknown until connected
  bus_ = state.busOverride || bus_;                  // the override sends everything there
  if (!bus_) return null;
  if (state.buses.includes(bus_)) return null;
  const pins = BUS_PINS[bus_] ? ` (${BUS_PINS[bus_]})` : '';
  return `${state.name || ADAPTER_NAME[state.adapter] || 'this adapter'} cannot reach ${bus_}${pins}. `
    + `Set "Bus wiring" to the bus the module is wired to${state.buses.length ? ` (${state.buses.join(' or ')})` : ''}.`;
}

/** The module the rest of the page acts on, or null when it cannot be resolved. */
function currentModule() {
  const sel = $('module').value;
  if (sel === 'custom') {
    const t = parseInt(state.customTx, 16);
    if (!Number.isInteger(t) || t < 0 || t > 0x7ff) return null;
    return { txid: t, name: `custom 0x${hex3(t)}`, short: hex3(t), bus: state.busOverride || 'HS-CAN', custom: true };
  }
  const txid = Number(sel);
  return state.modules.find(m => m.txid === txid) ?? null;
}

function moduleArg() {
  const m = currentModule();
  if (!m) return null;
  return m.rxid ? { txid: m.txid, rxid: m.rxid } : { txid: m.txid };
}

function syncModuleNote() {
  const m = currentModule();
  const note = $('modnote');
  if (!m) {
    note.textContent = $('module').value === 'custom'
      ? 'Enter a custom tx CAN id (3 hex digits, e.g. 7D0).' : '';
    note.className = 'note warn';
    return;
  }
  const why = reach(m.bus);
  if (why) {
    note.textContent = why;
    note.className = 'note warn';
  } else {
    const where = state.busOverride ? `${state.busOverride} (override)` : m.bus || '—';
    note.textContent = `${m.short || m.name} on ${where}` + (m.rxid ? `, rx 0x${hex3(m.rxid)}` : '');
    note.className = 'note';
  }
}

function fillModuleSelect() {
  const sel = $('module');
  const want = String(state.txid);
  const q = $('modsearch').value.trim().toLowerCase();
  const match = m => !q
    || m.name.toLowerCase().includes(q)
    || (m.short || '').toLowerCase().includes(q)
    || hex3(m.txid).toLowerCase().includes(q)
    || (m.rxid ? hex3(m.rxid).toLowerCase().includes(q) : false);

  const shown = state.modules.filter(match);
  const opts = shown.map(m => el('option', {
    value: String(m.txid),
    text: `${m.name}  [0x${hex3(m.txid)}, ${m.bus}]`,
  }));
  opts.push(el('option', { value: 'custom', text: 'Custom CAN id…' }));
  sel.replaceChildren(...opts);
  if (shown.some(m => String(m.txid) === want)) sel.value = want;
  else if (state.txid === 'custom') sel.value = 'custom';
  else sel.value = opts[0].value;
  onModulePicked(false);
}

function onModulePicked(remember = true) {
  const sel = $('module');
  const custom = sel.value === 'custom';
  $('customtx').hidden = !custom;
  state.txid = custom ? 'custom' : Number(sel.value);
  if (remember) settings.set('module', state.txid);
  syncModuleNote();
  bus.emit('module', currentModule());
}

// ---------------------------------------------------------------- jobs

let wakeLock = null;
const blockUnload = e => { e.preventDefault(); };

/**
 * Run one worker op with the shared job state. Returns the result, or
 * undefined when it was refused, failed or stopped (the reason is on screen).
 *
 * @param {{label:string, op:string, args?:object, onEvent?:Function,
 *          write?:boolean, needsModule?:boolean, quiet?:boolean, offline?:boolean,
 *          onError?:Function}} o   offline: needs no adapter
 */
async function run(o) {
  if (state.busy) {
    status('A job is already running. Wait for it, or press Stop.', 'bad');
    return undefined;
  }
  if (!o.offline && !state.connected) {
    status('Not connected. Choose an adapter and press Connect.', 'bad');
    return undefined;
  }
  if (o.write) {
    if (document.hidden) {
      status('This tab is in the background. Bring it to the front before writing.', 'bad');
      return undefined;
    }
    window.addEventListener('beforeunload', blockUnload);
    try {
      wakeLock = await navigator.wakeLock?.request('screen');
    } catch {
      log.warn('the screen wake lock was refused; keep the screen awake yourself');
    }
  }

  setBusy(true);
  setJob(`${o.label}…`);
  status('');
  log.info(`> ${o.label}`);
  try {
    if (!await defsFor(o.op)) return undefined;
    if (!o.offline && !state.connected) return undefined;   // lost while loading; already reported
    const data = await rpc.call(o.op, o.args ?? {}, o.onEvent);
    if (!o.quiet) status(`${o.label}: done`, 'ok');
    return data;
  } catch (e) {
    reportError(e, o.label, !o.offline);
    o.onError?.(e);
    return undefined;
  } finally {
    setJob('');
    setBusy(false);
    if (o.write) {
      window.removeEventListener('beforeunload', blockUnload);
      try { await wakeLock?.release(); } catch { /* already gone */ }
      wakeLock = null;
    }
  }
}

/**
 * A pure Python op: no adapter, no job slot, no wake lock. Definition lookups,
 * decode/encode and the XML helpers go through here, so they still work while
 * nothing is connected. Returns the result, or undefined after reporting why.
 */
async function compute(label, op, args = {}) {
  try {
    if (!await defsFor(op)) return undefined;
    return await rpc.call(op, args);
  } catch (e) {
    reportError(e, label);
    return undefined;
  }
}

function reportError(e, label, hint = true) {
  const code = e instanceof RpcError ? e.code : 'internal';
  const msg = e?.message || CODE_TEXT[code];
  if (code === 'cancelled') {
    status(`${label}: stopped. Nothing further was sent.`, 'bad');
    log.warn(`${label}: stopped by the user`);
    return;
  }
  const tail = hint && {
    op: 'Check the module, session and unlock level.',
    blocked: 'Nothing was sent. This is the send guard: the page asked for something it had not confirmed.',
    adapter: 'Check the adapter and the wiring, then connect again.',
    internal: 'Reload the page; if it repeats, keep the trace.',
  }[code] || '';
  status(`${label} failed: ${msg}`, 'bad');
  log.error(`${label}: ${msg}${tail ? ` — ${tail}` : ''}`);
}

// ---------------------------------------------------------------- adapter

async function pickAndConnect() {
  const adapter = $('adapter').value;
  let port = 0;
  if (adapter !== 'mock') {
    // The picker has to run inside this click handler: Chrome requires a user
    // gesture, and a permitted device must not pop a dialog at all.
    try {
      if (adapter === 'stn') {
        if (!navigator.serial) throw new Error('this browser has no Web Serial');
        const known = await navigator.serial.getPorts();
        const p = known.length === 1
          ? known[0]
          : await navigator.serial.requestPort({ filters: [{ usbVendorId: 0x0403 }, { usbVendorId: 0x067b }] });
        port = (await navigator.serial.getPorts()).indexOf(p);
      } else {
        if (!navigator.usb) throw new Error('this browser has no WebUSB');
        const known = await navigator.usb.getDevices();
        const d = known.length === 1
          ? known[0]
          : await navigator.usb.requestDevice({ filters: [{ vendorId: 0x1d50, productId: 0x606f }] });
        port = (await navigator.usb.getDevices()).indexOf(d);
      }
    } catch (e) {
      status(`No adapter chosen: ${e.message}`, 'bad');
      return;
    }
    if (port < 0) {
      status('The browser did not grant access to that adapter. Try Connect again.', 'bad');
      return;
    }
  }

  setBusy(true);
  setJob('Connecting…');
  status('');
  try {
    const d = await rpc.call('connect', {
      adapter,
      port,
      busOverride: state.busOverride || null,
    });
    state.connected = true;
    state.adapter = adapter;
    state.name = d.name || ADAPTER_NAME[adapter] || 'adapter';
    state.detail = d.detail || '';
    state.buses = Array.isArray(d.buses) ? d.buses : [];
    state.maxRequest = d.maxRequest ?? null;
    settings.set('adapter', adapter);
    log.info(`connected: ${state.name}${state.detail ? ` (${state.detail})` : ''}; `
      + `buses ${state.buses.join(', ') || 'none'}; largest request ${state.maxRequest ?? '?'} bytes`);
    status(`Connected to ${state.name}.`, 'ok');
    bus.emit('connect', state);
  } catch (e) {
    const hint = adapter === 'stn'
      ? 'Close anything else using the port (FORScan, vbflasher), then replug the adapter.'
      : adapter === 'gsusb'
        ? 'On Linux the kernel claims gs_usb: hand the adapter to the browser first.'
        : '';
    reportError(e, 'Connect');
    if (hint) log.warn(hint);
  } finally {
    setJob('');
    setBusy(false);
  }
}

async function disconnect() {
  setBusy(true);
  setJob('Disconnecting…');
  try {
    await rpc.call('disconnect', {});
    status('Disconnected.', '');
  } catch (e) {
    reportError(e, 'Disconnect');
  } finally {
    markDisconnected();
    setJob('');
    setBusy(false);
  }
}

function markDisconnected() {
  state.connected = false;
  state.adapter = null;
  state.buses = [];
  state.name = '';
  state.detail = '';
  bus.emit('disconnect', state);
  syncTopBar();
}

// ---------------------------------------------------------------- module info

/** Identity DIDs that name a VBF; hardware and assembly numbers do not. */
const SOFTWARE_DIDS = new Set(['F188', 'F120', 'F124', 'F125', 'F108', 'F10A']);
const PART_NUMBER = /^[A-Z0-9]{3,6}-[A-Z0-9]{3,8}-[A-Z0-9]{1,5}$/;

async function identify() {
  const m = currentModule();
  if (!m) return status('No module selected. Pick one in the top bar.', 'bad');
  const name = m.short || m.name;
  const why = reach(m.bus);
  if (why) return status(why, 'bad');
  const d = await run({
    label: `Ident ${name}`, op: 'ident', args: { module: moduleArg(), full: true }, quiet: true,
  });
  if (!d) return undefined;
  bus.emit('ident', { txid: m.txid, present: d.present, dids: d.dids, definition: d.definition });
  if (!d.present) {
    return status(`${m.name} did not answer. Check its power, the bus wiring and the module choice.`, 'bad');
  }
  state.ident[m.txid] = d.dids;
  const rows = [
    ['Module', `${m.name}, 0x${hex3(m.txid)}`],
    ['Bus', state.busOverride ? `${state.busOverride} (override)` : m.bus],
    ...d.info.map(i => [`${i.label} (${i.did})`, i.value ?? (i.error ? `— ${i.error}` : '— empty')]),
    ...(d.definition ? [['Best definition', d.definition]] : []),
  ];
  const got = d.info.filter(i => i.value).length;
  for (const [k, v] of rows) log.info(`   ${k}: ${v}`);
  status(`${name}: ${got} of ${d.info.length} identity values read.`, got ? 'ok' : 'warn');
  const copy = el('button', { type: 'button', text: 'Copy' });
  copy.addEventListener('click', async () => {
    const ok = await copyText(rows.map(r => r.join('\t')).join('\n'));
    copy.textContent = ok ? 'Copied' : 'Copy failed';
  });
  const parts = d.info.filter(i => SOFTWARE_DIDS.has(i.did) && PART_NUMBER.test(i.value ?? '')).map(i => i.value);
  const get = el('button', { type: 'button', text: 'Get its VBF files' });
  let wanted = false;
  get.addEventListener('click', () => { wanted = true; $('dlg').close(); });
  await confirmDialog({
    title: `Module info: ${name}`, rows, confirmText: 'Close', single: true,
    extra: el('p', { class: 'controls' }, copy, ...(parts.length ? [get] : [])),
  });
  if (wanted) {
    selectTab('files');
    bus.emit('files', parts);
  }
  return undefined;
}

// ---------------------------------------------------------------- definitions

// Loaded on first use: NEEDS cannot work without them, USES only loses names and
// descriptions. After a failure USES goes on without; NEEDS and Retry try again.
const NEEDS_DEFS = /^(cfg_candidates|cfg_search|cfg_load|ccc_defs|ccc_guess|ccc_decode)$/;
const USES_DEFS = /^(ident|scan|dtc_read|dtc_scan|did_read|did_poll)$/;
let defsLoading = null;
let defsFailed = false;

/** Resolves to false when `op` must not run: definitions it needs are missing, or Stop. */
async function defsFor(op) {
  if (state.defs) return true;
  const needs = NEEDS_DEFS.test(op);
  if (!needs && (defsFailed || !USES_DEFS.test(op))) return true;
  const outcome = await loadDefs();
  return outcome === 'ok' || (outcome === 'failed' && !needs);
}

/**
 * One shared load. Resolves to 'ok', 'failed' or 'cancelled'; the reason is on
 * screen. It does not take the job slot, so opening a tab never blocks a click.
 */
function loadDefs() {
  defsLoading ??= fetchDefs().finally(() => { defsLoading = null; });
  return defsLoading;
}

async function fetchDefs() {
  const bar = el('progress', { max: 1, value: 0 });
  $('defsstate').replaceChildren('Definitions: loading ', bar);
  $('defsstate').className = 'note';
  $('defsload').hidden = true;
  try {
    const d = await rpc.call('defs_load', {}, ev => {
      if (ev?.kind === 'download' && ev.total) {
        bar.max = ev.total;
        bar.value = ev.done ?? 0;
        bar.title = `${bytesText(ev.done)} of ${bytesText(ev.total)}`;
      }
    });
    state.defs = d;
    defsFailed = false;
    $('defsstate').textContent = 'Definitions: loaded';
    $('defsstate').className = 'note ok';
    log.info(`definitions ready: ${bytesText(d.bytes)}${d.cached ? ', served from the browser cache' : ''}`);
    bus.emit('defs', d);
    return 'ok';
  } catch (e) {
    const cancelled = e?.code === 'cancelled';
    defsFailed = !cancelled;
    $('defsstate').textContent = 'Definitions: not loaded';
    $('defsstate').className = 'note warn';
    $('defsload').hidden = false;
    reportError(e, 'Load definitions');
    if (!cancelled) log.warn('reads still work, without descriptions and DID names');
    return cancelled ? 'cancelled' : 'failed';
  }
}

// ---------------------------------------------------------------- tabs

function buildTabs(ctx) {
  const list = $('tablist');
  const host = $('panels');
  for (const mod of TABS) {
    const tab = el('button', {
      type: 'button',
      role: 'tab',
      id: `tab-${mod.id}`,
      'aria-controls': `panel-${mod.id}`,
      'aria-selected': 'false',
      text: mod.title,
    });
    tab.tabIndex = -1;
    tab.addEventListener('click', () => selectTab(mod.id));
    list.append(tab);

    const view = mod.create(ctx);
    view.element.classList.add('tabroot');      // see app.css: keeps the flex chain
    const panel = el('div', {
      role: 'tabpanel',
      id: `panel-${mod.id}`,
      'aria-labelledby': `tab-${mod.id}`,
      hidden: true,
    }, view.element);
    host.append(panel);
    panels.set(mod.id, { mod, view, tab, panel });
  }

  list.addEventListener('keydown', e => {
    const ids = [...panels.keys()];
    const at = ids.indexOf(activeTab);
    const to = e.key === 'ArrowRight' ? at + 1
      : e.key === 'ArrowLeft' ? at - 1
        : e.key === 'Home' ? 0
          : e.key === 'End' ? ids.length - 1 : null;
    if (to === null) return;
    const id = ids[(to + ids.length) % ids.length];
    selectTab(id);
    panels.get(id).tab.focus();
    e.preventDefault();
  });
}

function selectTab(id) {
  if (!panels.has(id) || id === activeTab) {
    if (id === activeTab) return;
    id = [...panels.keys()][0];
  }
  for (const [key, p] of panels) {
    const on = key === id;
    p.tab.setAttribute('aria-selected', String(on));
    p.tab.tabIndex = on ? 0 : -1;
    p.panel.hidden = !on;
    if (!on && key === activeTab) p.view.onHide?.();
  }
  activeTab = id;
  settings.set('tab', id);
  panels.get(id).view.onShow?.();
}

// ---------------------------------------------------------------- start

let capProblemFatal = false;

function boot() {
  log = new LogPanel();
  $('boot').hidden = true;
  $('top').hidden = false;
  $('main').hidden = false;

  // Adapter choice. ?mock adds the mock adapter and starts on it, so the whole
  // page can be used with no hardware present.
  const adapterSel = $('adapter');
  if (MOCK) {
    adapterSel.append(el('option', { value: 'mock', text: 'Mock adapter (no hardware)' }));
  }
  const env = liveEnv(MOCK);
  for (const o of adapterSel.options) {
    if (o.value === 'stn' && !env.serial) o.disabled = true;
    if (o.value === 'gsusb' && !env.usb) o.disabled = true;
  }
  adapterSel.value = MOCK ? 'mock' : (settings.get('adapter', 'stn') || 'stn');
  if (adapterSel.selectedOptions[0]?.disabled) {
    adapterSel.value = [...adapterSel.options].find(o => !o.disabled)?.value ?? adapterSel.value;
  }

  const problem = browserProblem(env);
  if (problem) {
    const w = $('browserwarn');
    w.textContent = MOCK ? `${problem} The mock adapter still works.` : problem;
    w.hidden = false;
    capProblemFatal = !MOCK && !env.jspi;
  }

  $('busoverride').value = state.busOverride;
  $('customtx').value = state.customTx;

  $('connect').addEventListener('click', pickAndConnect);
  $('disconnect').addEventListener('click', disconnect);
  $('defsload').addEventListener('click', async () => {
    if (await loadDefs() === 'ok') status('Definitions loaded. Read again to see descriptions and names.', 'ok');
  });
  $('ident').addEventListener('click', identify);
  $('stop').addEventListener('click', () => {
    rpc.stop();
    log.warn('stop requested');
    status('Stop requested; waiting for the current request to finish.', '');
  });
  $('adapter').addEventListener('change', () => settings.set('adapter', $('adapter').value));
  $('busoverride').addEventListener('change', async () => {
    const want = $('busoverride').value;
    if (state.connected) {
      setBusy(true);
      try {
        await rpc.call('wiring', { busOverride: want || null });
        status(want ? `All modules now go to ${want}.` : 'Each module now uses its own bus.', 'ok');
      } catch (e) {
        $('busoverride').value = state.busOverride;     // nothing changed in the worker
        reportError(e, 'Change bus wiring');
        return;
      } finally {
        setBusy(false);
      }
    }
    state.busOverride = want;
    settings.set('busOverride', want);
    syncModuleNote();
    bus.emit('module', currentModule());
  });
  $('modsearch').addEventListener('input', fillModuleSelect);
  $('module').addEventListener('change', () => onModulePicked());
  $('customtx').addEventListener('input', () => {
    state.customTx = $('customtx').value.trim().toUpperCase();
    settings.set('customTx', state.customTx);
    syncModuleNote();
    bus.emit('module', currentModule());
  });
  // Enter in the search box jumps to the single remaining match.
  $('modsearch').addEventListener('keydown', e => {
    if (e.key === 'Enter') { $('module').focus(); e.preventDefault(); }
  });

  rpc = new Rpc(workerUrl(), {
    onLog: (text, level) => log.add(text, level),
    onTrace: line => log.addTrace(line),
    onLost: message => {
      markDisconnected();
      const w = $('lostwarn');
      w.textContent = `Adapter lost: ${message}. Check the cable and press Connect again.`;
      w.hidden = false;
      log.error(`adapter lost: ${message}`);
      status('Adapter lost.', 'bad');
    },
    onCrash: message => {
      markDisconnected();
      capProblemFatal = true;
      const w = $('lostwarn');
      w.textContent = `The worker stopped: ${message}. Reload the page to start it again.`;
      w.hidden = false;
      log.error(`worker stopped: ${message}`);
      setJob('');
      setBusy(false);
      syncTopBar();
    },
  });
  document.addEventListener('visibilitychange', () => rpc.hidden(document.hidden));
  if (document.hidden) rpc.hidden(true);

  const ctx = {
    rpc,
    log,
    settings,
    run,
    compute,
    status,
    confirm: confirmDialog,
    tell: tellDialog,
    modules: () => state.modules,
    module: currentModule,
    moduleArg,
    setModule: txid => {
      $('modsearch').value = '';
      state.txid = txid;
      fillModuleSelect();
      settings.set('module', txid);
    },
    reach,
    buses: () => (state.busOverride ? [state.busOverride] : state.buses),
    state,
    on: (ev, fn) => bus.on(ev, fn),
  };

  buildTabs(ctx);
  selectTab(settings.get('tab', TABS[0].id));
  syncTopBar();

  // A debugging handle; also what the UI tests drive.
  globalThis.app = { state, rpc, log, ctx, panels, selectTab, run, status };

  rpc.ready.then(({ version }) => {
    log.info(`worker ready${version ? `, core ${version}` : ''}`);
    status('Ready. Connect an adapter to start.', '');
    return rpc.call('modules', {});
  }).then(d => {
    state.modules = (d?.modules ?? []).slice();
    fillModuleSelect();
    bus.emit('modules', state.modules);
    log.info(`${state.modules.length} module profiles`);
  }).catch(e => {
    status(`The worker did not start: ${e.message}`, 'bad');
    log.error(`worker startup: ${e.message}`);
  });

  // A worker that neither starts nor fails leaves the page looking dead. Say so
  // rather than spinning for ever; it still works if the worker turns up later.
  const readySeconds = Number(new URLSearchParams(location.search).get('readyTimeout')) || 30;
  setTimeout(() => {
    if (rpc.version !== null || rpc.dead) return;
    status(`The worker has not started after ${readySeconds} seconds and has not reported an `
      + 'error. Reload the page; if it repeats, the worker build is incomplete '
      + '(check that worker/, py/ and pyodide/ were all deployed).', 'bad');
    log.error(`worker: silent for ${readySeconds} s — no "ready", no error`);
  }, readySeconds * 1000);

  window.addEventListener('keydown', e => {
    // Escape stops the running job from anywhere, like the desktop X button.
    if (e.key === 'Escape' && state.busy && !document.querySelector('dialog[open]')) {
      rpc.stop();
      log.warn('stop requested (Escape)');
    }
  });
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
else boot();
