// UI tests: drive the real page in headless Chrome over CDP.
//
//   node --test web/test/ui.test.mjs
//
// A static server from the stdlib serves web/ on a random port; Chrome runs
// headless with a throwaway profile and port 0; everything talks over Node's
// built-in WebSocket. The page uses ?mock and the fake worker in this
// directory, so no hardware, no Pyodide and none of the other workers' files
// are needed.
//
// Any console error, page exception or unhandled rejection fails the test that
// produced it.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');                 // web/
const CHROME = '/usr/sbin/google-chrome-stable';
const SHOTS = path.join(os.homedir(), '.hermes/cache/scratch/web-ui-shots');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.wasm': 'application/wasm',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.vbf': 'application/octet-stream',
};

// ---------------------------------------------------------------- server

/**
 * `?csp=loose` serves index.html with 'unsafe-eval' added, so the real-worker
 * check can tell "Pyodide needs unsafe-eval" apart from "the worker is broken".
 * Nothing else ever uses it; the shipped CSP is what every other test runs on.
 */
function loosenCsp(body, file, url) {
  if (path.basename(file) !== 'index.html' || url.searchParams.get('csp') !== 'loose') return body;
  return Buffer.from(String(body).replace("'wasm-unsafe-eval'", "'wasm-unsafe-eval' 'unsafe-eval'"));
}

function startServer(root, fallback = null) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/favicon.ico') {
      res.writeHead(204).end();
      return;
    }
    const rel = decodeURIComponent(url.pathname).replace(/^\/+/, '') || 'index.html';
    if (rel.startsWith('ids/')) {                    // stands in for the part-search service
      const pn = /^ids\/file\/([A-Z0-9-]+)$/.exec(rel)?.[1];
      const sbl = pn && await fs.readFile(path.join(ROOT, '..', 'sbl', `${pn}.vbf`)).catch(() => null);
      if (sbl) res.writeHead(200, { 'content-length': sbl.length }).end(sbl);
      else res.writeHead(404, { 'content-type': 'application/json' }).end('{"ok":false}');
      return;
    }
    const file = path.resolve(root, rel);
    if (!file.startsWith(root)) {
      res.writeHead(403).end('no');
      return;
    }
    let body;
    let served = file;
    try {
      body = await fs.readFile(file);
    } catch {
      // The runtime payload (py/, pyodide/, defs/, sbl/) only exists in the
      // staged build; fall back to it so the current page and worker can be
      // tried against it.
      try {
        served = path.resolve(fallback ?? root, rel);
        body = await fs.readFile(served);
      } catch {
        res.writeHead(404, { 'content-type': 'text/plain' }).end('not found');
        return;
      }
    }
    res.writeHead(200, {
      'content-type': MIME[path.extname(served)] ?? 'application/octet-stream',
      'cache-control': 'no-store',
    }).end(loosenCsp(body, served, url));
  });
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ base: `http://127.0.0.1:${server.address().port}`, close: () => server.close() });
    });
  });
}

// ---------------------------------------------------------------- chrome

async function launchChrome() {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'vbf-ui-'));
  const proc = spawn(CHROME, [
    '--headless=new',
    '--remote-debugging-port=0',
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-features=Translate,OptimizationHints',
    '--force-color-profile=srgb',
    'about:blank',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });

  const endpoint = await new Promise((resolve, reject) => {
    let buf = '';
    const t = setTimeout(() => reject(new Error(`chrome did not report a DevTools port:\n${buf}`)), 30_000);
    proc.stderr.on('data', d => {
      buf += d;
      const m = buf.match(/DevTools listening on (ws:\/\/\S+)/);
      if (m) { clearTimeout(t); resolve(m[1]); }
    });
    proc.on('exit', c => { clearTimeout(t); reject(new Error(`chrome exited with ${c}:\n${buf}`)); });
  });

  return {
    endpoint,
    async close() {
      proc.kill('SIGTERM');
      await new Promise(r => proc.once('exit', r)).catch(() => {});
      await fs.rm(profile, { recursive: true, force: true }).catch(() => {});
    },
  };
}

// ---------------------------------------------------------------- CDP

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.waiting = new Map();
    this.listeners = new Set();
    ws.addEventListener('message', e => {
      const m = JSON.parse(e.data);
      if (m.id !== undefined) {
        const p = this.waiting.get(m.id);
        this.waiting.delete(m.id);
        if (!p) return;
        if (m.error) p.reject(new Error(`${p.method}: ${m.error.message}`));
        else p.resolve(m.result);
        return;
      }
      for (const fn of this.listeners) fn(m);
    });
  }

  static async open(endpoint) {
    const ws = new WebSocket(endpoint);
    await new Promise((res, rej) => {
      ws.addEventListener('open', res, { once: true });
      ws.addEventListener('error', () => rej(new Error('cannot reach the DevTools endpoint')), { once: true });
    });
    return new Cdp(ws);
  }

  send(method, params = {}, sessionId) {
    const id = ++this.id;
    const msg = { id, method, params };
    if (sessionId) msg.sessionId = sessionId;
    this.ws.send(JSON.stringify(msg));
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject, method });
      setTimeout(() => {
        if (this.waiting.delete(id)) reject(new Error(`${method}: timed out`));
      }, 30_000);
    });
  }

  on(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  close() { this.ws.close(); }
}

// ---------------------------------------------------------------- page

class Page {
  constructor(cdp, sessionId, targetId) {
    this.cdp = cdp;
    this.sid = sessionId;
    this.tid = targetId;
    this.problems = [];
    this.workerLog = [];
    this.childSids = new Set();
    this.allowed = [];
    this.off = cdp.on(m => {
      if (m.method === 'Target.attachedToTarget' && m.sessionId === this.sid) {
        const sid = m.params.sessionId;
        this.childSids.add(sid);
        // Dedicated workers are their own target: their console is the only
        // place a CSP refusal inside the worker shows up.
        cdp.send('Runtime.enable', {}, sid).catch(() => {});
        cdp.send('Log.enable', {}, sid).catch(() => {});
        cdp.send('Runtime.runIfWaitingForDebugger', {}, sid).catch(() => {});
        return;
      }
      if (this.childSids.has(m.sessionId)) {
        if (m.method === 'Runtime.consoleAPICalled') {
          this.workerLog.push(`${m.params.type}: ${m.params.args.map(describe).join(' ')}`);
        } else if (m.method === 'Runtime.exceptionThrown') {
          const d = m.params.exceptionDetails;
          this.workerLog.push(`exception: ${d.exception?.description || d.text}`);
        } else if (m.method === 'Log.entryAdded') {
          this.workerLog.push(`log(${m.params.entry.source}): ${m.params.entry.text}`);
        }
        return;
      }
      if (m.sessionId !== this.sid) return;
      if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
        this._note('console.error: ' + m.params.args.map(describe).join(' '));
      } else if (m.method === 'Runtime.exceptionThrown') {
        const d = m.params.exceptionDetails;
        this._note('exception: ' + (d.exception?.description || d.text));
      } else if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') {
        this._note(`log(${m.params.entry.source}): ${m.params.entry.text}`);
      }
    });
  }

  _note(text) {
    if (this.allowed.some(re => re.test(text))) return;
    this.problems.push(text);
  }

  /** Errors matching these patterns are expected by the current test. */
  allow(...res) { this.allowed.push(...res); }

  static async open(cdp, { width = 1280, height = 800, dark = false } = {}) {
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    const page = new Page(cdp, sessionId, targetId);
    await page.cmd('Runtime.enable');
    await page.cmd('Page.enable');
    await page.cmd('Log.enable');
    await page.cmd('Target.setAutoAttach',
      { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
    await page.viewport(width, height);
    await page.dark(dark);
    return page;
  }

  cmd(method, params) { return this.cdp.send(method, params, this.sid); }

  viewport(width, height) {
    return this.cmd('Emulation.setDeviceMetricsOverride',
      { width, height, deviceScaleFactor: 1, mobile: height > width });
  }

  dark(on) {
    return this.cmd('Emulation.setEmulatedMedia',
      { features: [{ name: 'prefers-color-scheme', value: on ? 'dark' : 'light' }] });
  }

  /** Runs in the page before any script of the next document. */
  prelude(source) { return this.cmd('Page.addScriptToEvaluateOnNewDocument', { source }); }

  async goto(url) {
    await this.cmd('Page.navigate', { url });
    await this.waitFor('document.readyState === "complete"');
  }

  async ev(expression) {
    const r = await this.cmd('Runtime.evaluate',
      { expression, awaitPromise: true, returnByValue: true, userGesture: true });
    if (r.exceptionDetails) {
      throw new Error(`evaluate failed: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`);
    }
    return r.result.value;
  }

  async waitFor(expression, { timeout = 20_000, what = expression } = {}) {
    const end = Date.now() + timeout;
    let last;
    for (;;) {
      try {
        last = await this.ev(`(() => { try { return ${expression}; } catch (e) { return 'ERR ' + e.message; } })()`);
      } catch (e) {
        last = e.message;
      }
      if (last && last !== true && String(last).startsWith('ERR ')) {
        // keep polling: the page may not have built that node yet
      } else if (last) {
        return last;
      }
      if (Date.now() > end) throw new Error(`timed out waiting for ${what} (last value: ${JSON.stringify(last)})`);
      await new Promise(r => setTimeout(r, 25));
    }
  }

  text(selector) {
    return this.ev(`document.querySelector(${JSON.stringify(selector)})?.textContent ?? null`);
  }

  click(selector) {
    return this.ev(`(document.querySelector(${JSON.stringify(selector)}) ?? (() => { throw new Error('no ${selector}'); })()).click(), true`);
  }

  async press(key, { shift = false, ctrl = false } = {}) {
    const info = KEYS[key] ?? { code: key, vk: key.charCodeAt(0) };
    const mods = (shift ? 8 : 0) | (ctrl ? 2 : 0);
    const base = {
      key, code: info.code, windowsVirtualKeyCode: info.vk, nativeVirtualKeyCode: info.vk,
      modifiers: mods,
    };
    await this.cmd('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base });
    if (info.text) await this.cmd('Input.dispatchKeyEvent', { type: 'char', ...base, text: info.text });
    await this.cmd('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
  }

  async shot(name) {
    await fs.mkdir(SHOTS, { recursive: true });
    const { data } = await this.cmd('Page.captureScreenshot', { format: 'png' });
    const file = path.join(SHOTS, `${name}.png`);
    await fs.writeFile(file, Buffer.from(data, 'base64'));
    return file;
  }

  async close() {
    this.off();
    await this.cdp.send('Target.closeTarget', { targetId: this.tid }).catch(() => {});
  }

  check() {
    assert.deepEqual(this.problems, [], `page reported errors:\n${this.problems.join('\n')}`);
  }
}

const KEYS = {
  Enter: { code: 'Enter', vk: 13 },
  Escape: { code: 'Escape', vk: 27 },
  Tab: { code: 'Tab', vk: 9 },
  ArrowDown: { code: 'ArrowDown', vk: 40 },
  ArrowUp: { code: 'ArrowUp', vk: 38 },
  ArrowRight: { code: 'ArrowRight', vk: 39 },
  ArrowLeft: { code: 'ArrowLeft', vk: 37 },
  ' ': { code: 'Space', vk: 32, text: ' ' },
};

const describe = a => (a.value !== undefined ? JSON.stringify(a.value) : a.description || a.type);

// ---------------------------------------------------------------- harness

let server;
let chrome;
let cdp;

before(async () => {
  assert.ok(fsSync.existsSync(CHROME), `${CHROME} is missing`);
  server = await startServer(ROOT);
  chrome = await launchChrome();
  cdp = await Cdp.open(chrome.endpoint);
  await fs.mkdir(SHOTS, { recursive: true });
}, { timeout: 60_000 });

after(async () => {
  cdp?.close();
  await chrome?.close();
  server?.close();
});

const PAGE = '/index.html?mock&worker=test/fake-worker.mjs';
const FAST = `${PAGE}?fast=1`;        // the worker sees ?fast=1 in its own URL

/** Opens the page, waits for the worker and the module list, runs `fn`. */
async function withPage(fn, { query = FAST, keepStorage = false, prelude, ...opts } = {}) {
  const page = await Page.open(cdp, opts);
  try {
    if (prelude) await page.prelude(prelude);
    await page.goto(server.base + query);
    if (!keepStorage) {
      // Clear and reload, rather than visiting a bare URL: the page would then
      // look for the real worker, 404, and log an error this harness counts.
      // IndexedDB holds the backups, which are shared by every page in this
      // browser profile, so they have to go too.
      await page.ev(`(async () => {
        localStorage.clear();
        await new Promise(r => { const q = indexedDB.deleteDatabase('vbflasher');
          q.onsuccess = q.onerror = q.onblocked = r; });
        return true; })()`);
      await page.goto(server.base + query);
    }
    await page.waitFor('document.getElementById("module").options.length > 1',
      { what: 'the module list' });
    await fn(page);
    page.check();
  } finally {
    await page.close();
  }
}

/** Connect with the mock adapter and wait for the top bar to say so. */
async function connect(page) {
  await page.click('#connect');
  await page.waitFor('document.getElementById("conn").classList.contains("ok")',
    { what: 'the connected chip' });
}

const shotIdent = page => page.shot('14-ident-desktop-light');

async function selectModule(page, short) {
  await page.ev(`(() => {
    const s = document.getElementById('modsearch');
    s.value = ${JSON.stringify(short)};
    s.dispatchEvent(new Event('input'));
    const sel = document.getElementById('module');
    sel.dispatchEvent(new Event('change'));
    return sel.selectedOptions[0].textContent;
  })()`);
}

const rows = page => page.ev('[...document.querySelectorAll("[role=tabpanel]:not([hidden]) tbody tr")]'
  + '.map(tr => [...tr.children].map(td => td.textContent))');

/** Wait until no job is running; Stop is the page's own busy indicator. */
const idle = page => page.waitFor('document.getElementById("stop").disabled', { what: 'the page to go idle' });

/**
 * Click something that starts a job and wait for its final result line. Waiting
 * on the busy flag alone is not enough: `run` blanks the result line first, so
 * the empty string would match before the job has said anything.
 */
async function settle(page, expr, pattern) {
  await page.ev(expr);
  await page.waitFor(`!app.state.busy && /${pattern}/`
    + '.test(document.getElementById("result").textContent)', { what: `a result matching /${pattern}/` });
}

/** Wait for the shared dialog to show a particular title. */
const waitDialog = (page, titleRe) => page.waitFor(
  `document.getElementById("dlg").open && /${titleRe}/.test(document.getElementById("dlg-title").textContent)`,
  { what: `the dialog titled /${titleRe}/` });

/**
 * Close the shared dialog with a definite outcome and wait until it is gone.
 * `dialog.close(value)` rather than a button click: a programmatic click on the
 * submit button intermittently closed the dialog as cancelled in this harness,
 * which made the screenshot walk flaky. The button path itself is covered by
 * the dialog tests above.
 */
async function closeDialog(page, id = 'dlg-cancel') {
  await page.ev(`document.getElementById('dlg').close(${id === 'dlg-ok' ? "'ok'" : "'cancel'"})`);
  await page.waitFor('!document.getElementById("dlg").open', { what: 'the dialog to close' });
}

// ---------------------------------------------------------------- tests

test('shell loads with the three finished tabs and nothing half-built', async () => {
  await withPage(async page => {
    assert.equal(await page.ev('document.title'), 'VBFlasher');
    const tabs = await page.ev('[...document.querySelectorAll("[role=tab]")].map(t => t.textContent)');
    assert.deepEqual(tabs, ['Modules', 'DTCs', 'DIDs', 'Configuration', 'Central config', 'Files']);
    assert.equal(await page.ev('document.querySelectorAll("[role=tabpanel]:not([hidden])").length'), 1);
    assert.match(await page.text('#result'), /Connect an adapter/);
    assert.equal(await page.ev('document.getElementById("conn").textContent'), 'Not connected');
    // 19 module profiles plus the custom entry.
    assert.equal(await page.ev('document.getElementById("module").options.length'), 20);
    assert.equal(await page.ev('document.getElementById("logpanel").hidden'), false);
    // Every control carries a label.
    assert.deepEqual(await page.ev(`[...document.querySelectorAll('input,select')]
      .filter(c => !c.labels?.length && !c.getAttribute('aria-label') && c.type !== 'hidden')
      .map(c => c.id || c.outerHTML.slice(0, 60))`), []);
  });
});

test('an unsupported browser says so and still offers the mock', async () => {
  await withPage(async page => {
    assert.equal(await page.ev('document.getElementById("browserwarn").hidden'), false);
    const warn = await page.text('#browserwarn');
    assert.match(warn, /no Web Serial and no WebUSB/);
    assert.match(warn, /mock adapter still works/);
    assert.equal(await page.ev('document.querySelector("#adapter option[value=stn]").disabled'), true);
    // The mock still connects.
    await connect(page);
  }, {
    prelude: `delete Navigator.prototype.serial; delete Navigator.prototype.usb;`,
  });
}, { timeout: 60_000 });

test('operations refuse politely while nothing is connected', async () => {
  await withPage(async page => {
    await page.click('#tab-dtc');
    await page.click('[role=tabpanel]:not([hidden]) button');
    assert.match(await page.text('#result'), /Not connected\. Choose an adapter and press Connect\./);
  });
});

test('connect reports the adapter, its buses and what it cannot reach', async () => {
  await withPage(async page => {
    await connect(page);
    assert.match(await page.text('#conn'), /ELS27 v2\.0 \(mock\) — HS-CAN, MS-CAN/);
    assert.match(await page.text('#result'), /Connected to ELS27/);

    await selectModule(page, 'WACM');
    const note = await page.text('#modnote');
    assert.match(note, /cannot reach I-CAN/);
    assert.match(note, /Set "Bus wiring" to the bus the module is wired to/);
    // Still selectable: the picker kept it.
    assert.match(await page.ev('document.getElementById("module").selectedOptions[0].textContent'), /WACM/);

    // The wiring can be changed while connected, but only to a bus this adapter has.
    assert.deepEqual(JSON.parse(await page.ev(`JSON.stringify([document.getElementById('busoverride').disabled,
      ...[...document.getElementById('busoverride').options].map(o => o.disabled)])`)), [false, false, false, false, true]);
    await page.ev(`(() => { const s = document.getElementById('busoverride');
      s.value = 'HS-CAN'; s.dispatchEvent(new Event('change')); })()`);
    await page.waitFor('/HS-CAN \\(override\\)/.test(document.getElementById("modnote").textContent)',
      { what: 'the new wiring without a reconnect' });
    assert.equal(await page.ev('app.state.connected'), true);
    assert.match(await page.text('#result'), /All modules now go to HS-CAN/);
  });
}, { timeout: 60_000 });

test('Ident shows the module info from any tab and says when a module is silent', async () => {
  await withPage(async page => {
    assert.equal(await page.ev('document.getElementById("ident").disabled'), true);
    await connect(page);
    await selectModule(page, '730');                      // PSCM: its F124 is refused
    await page.click('#tab-dtc');
    await page.click('#ident');
    await waitDialog(page, 'Module info: PSCM');
    const text = await page.text('#dlg-body');
    assert.match(text, /F111/);
    assert.match(text, /MK1T-14F099-AA/);
    assert.match(text, /requestOutOfRange/);
    assert.equal(await page.ev('document.getElementById("dlg-cancel").hidden'), true);
    await shotIdent(page);
    await page.click('#dlg-ok');
    await page.click('#tab-modules');
    const row = (await rows(page)).find(r => r[1].startsWith('730'));
    assert.equal(row[3], 'present');
    assert.equal(row[4], 'MK1T-14F099-AA', 'the Modules tab is filled in too');

    await selectModule(page, '706');
    await page.click('#ident');
    await page.waitFor('/did not answer/.test(document.getElementById("result").textContent)', { what: 'the silent message' });
    assert.equal(await page.ev('document.getElementById("dlg").open'), false);
  });
}, { timeout: 60_000 });

test('Files gets VBFs by part number without an adapter and saves only checked ones', async () => {
  await withPage(async page => {
    await page.click('#tab-files');
    await page.ev(`(() => { window.saved = []; const c = HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click = function () { window.saved.push([this.download, this.getAttribute('href').slice(0, 9)]); }; })()`);
    const go = v => page.ev(`(() => { const i = document.querySelector('#panel-files input[type=text]'); i.value = ${JSON.stringify(v)};
      [...document.querySelectorAll('#panel-files button')].find(b => b.textContent === 'Get files').click(); })()`);
    await go('mk1t-14d003-ad, XX1T-1-AA BIG1T-14G139-SR');
    await page.waitFor('/2 of 3 file/.test(document.getElementById("result").textContent)', { what: 'the summary' });
    const table = await rows(page);
    assert.match(table[0].join('|'), /MK1T-14D003-AD\|EXE\|PSCM 0x730\|16 kB\|2\|IDS\|OK/);
    assert.match(table[1].join('|'), /does not have this part number/);
    assert.match(table[2].join('|'), /90\.0 MB.*too large to check/);
    await page.shot('15-files-desktop-light');
    await page.ev(`[...document.querySelectorAll('#panel-files button')].find(b => b.textContent === 'Save all').click()`);
    assert.deepEqual(JSON.parse(await page.ev('JSON.stringify(window.saved)')),
      [['MK1T-14D003-AD.vbf', 'blob:http'], ['BIG1T-14G139-SR.vbf', 'ids/fdrs/']]);
  });
}, { timeout: 60_000 });

test('Ident offers the VBF files of the module it read', async () => {
  await withPage(async page => {
    await connect(page);
    await selectModule(page, 'BCM');
    await page.click('#ident');
    await waitDialog(page, 'Module info: BCM');
    await page.ev(`[...document.querySelectorAll('#dlg-body button')].find(b => b.textContent === 'Get its VBF files').click()`);
    await page.waitFor('/2 of 2 file/.test(document.getElementById("result").textContent)', { what: 'the files' });
    assert.deepEqual((await rows(page)).map(r => r[0]).sort(), ['MK1T-14C088-AA', 'MK1T-14C204-AC']);
    assert.equal(await page.ev('document.getElementById("tab-files").getAttribute("aria-selected")'), 'true');
  });
}, { timeout: 60_000 });

test('module search finds a module by name, short name and CAN id', async () => {
  await withPage(async page => {
    const count = () => page.ev('document.getElementById("module").options.length');
    await page.ev(`(() => { const s = document.getElementById('modsearch');
      s.value = 'pscm'; s.dispatchEvent(new Event('input')); })()`);
    assert.equal(await count(), 2);                       // PSCM + "Custom CAN id…"
    assert.match(await page.ev('document.getElementById("module").options[0].textContent'), /PSCM/);

    await page.ev(`(() => { const s = document.getElementById('modsearch');
      s.value = '7e0'; s.dispatchEvent(new Event('input')); })()`);
    assert.match(await page.ev('document.getElementById("module").options[0].textContent'), /PCM \(engine\)/);

    await page.ev(`(() => { const s = document.getElementById('modsearch');
      s.value = 'instrument'; s.dispatchEvent(new Event('input')); })()`);
    assert.match(await page.ev('document.getElementById("module").options[0].textContent'), /IPC/);

    // A custom CAN id needs three hex digits before it can be used.
    await page.ev(`(() => { const sel = document.getElementById('module');
      sel.value = 'custom'; sel.dispatchEvent(new Event('change')); })()`);
    assert.equal(await page.ev('document.getElementById("customtx").hidden'), false);
    assert.match(await page.text('#modnote'), /Enter a custom tx CAN id/);
    await page.ev(`(() => { const i = document.getElementById('customtx');
      i.value = '7d0'; i.dispatchEvent(new Event('input')); })()`);
    assert.match(await page.text('#modnote'), /7D0/);
  });
});

test('modules scan fills the table live and "Use this module" works by keyboard', async () => {
  await withPage(async page => {
    await connect(page);
    await page.click('[role=tabpanel]:not([hidden]) button');     // Scan all modules
    await page.waitFor('document.getElementById("stop").disabled', { what: 'the scan to finish' });

    const table = await rows(page);
    const byName = Object.fromEntries(table.map(r => [r[0], r]));
    const bcm = byName['BCM (body control)'];
    assert.equal(bcm[3], 'present');
    assert.equal(bcm[1], '726/72E');
    assert.equal(bcm[2], 'HS-CAN');
    assert.equal(bcm[4], 'MK1T-14F094-AA');               // F111
    assert.equal(bcm[5], 'MK1T-14C204-AC');               // F188
    assert.equal(bcm[9], 'WMOCK0VIN00000042');            // VIN
    assert.equal(bcm[10], 'Mock C1MCA BCM 2015 (verify)');
    assert.equal(byName['HCM (headlamp control module)'][3], 'silent');
    // I-CAN modules were skipped, not scanned.
    assert.equal(byName['WACM (wireless accessory charging)'][3], 'out of reach');
    assert.match(await page.text('#result'), /8 of 17 module\(s\) answered/);

    // Select the PCM row with the keyboard and press Enter to adopt it.
    await page.ev(`(() => { const tr = [...document.querySelectorAll('#panel-modules tbody tr')]
      .find(tr => tr.children[0].textContent.startsWith('PCM')); tr.children[0].click(); tr.focus(); })()`);
    await page.press('Enter');
    assert.match(await page.text('#result'), /is now the current module/);
    assert.match(await page.ev('document.getElementById("module").selectedOptions[0].textContent'), /PCM \(engine\)/);
  });
}, { timeout: 120_000 });

test('DTCs: read, hide not-completed, filter, sort and export', async () => {
  await withPage(async page => {
    await connect(page);
    await selectModule(page, 'BCM');
    await page.click('#tab-dtc');
    await page.click('#panel-dtc button');                        // Read DTCs
    await page.waitFor('document.querySelectorAll("#panel-dtc tbody tr").length > 0',
      { what: 'DTC rows' });

    let table = await rows(page);
    assert.equal(table.length, 2);                                // two of four are "actual"
    assert.deepEqual(table.map(r => r[1]).sort(), ['B10A4-9', 'U0140-98']);
    assert.equal(table[0][2], 'B10A49');
    assert.equal(table[0][3], '0x2F');
    assert.match(table[0][4], /confirmed/);
    assert.match(table[0][5], /\S/);                               // definitions came on their own
    assert.match(await page.text('#result'), /2 shown, 2 hidden of 4/);

    // Show the stored-but-not-completed codes too.
    await page.ev(`(() => { const c = [...document.querySelectorAll('#panel-dtc input[type=checkbox]')][0];
      c.click(); })()`);
    table = await rows(page);
    assert.equal(table.length, 4);

    await page.ev(`(() => { const f = document.querySelector('#panel-dtc input[type=search]');
      f.value = 'b1d23'; f.dispatchEvent(new Event('input')); })()`);
    table = await rows(page);
    assert.equal(table.length, 1);
    assert.equal(table[0][1], 'B1D23-14');

    await page.ev(`(() => { const f = document.querySelector('#panel-dtc input[type=search]');
      f.value = ''; f.dispatchEvent(new Event('input')); })()`);

    // Sort by the raw column, twice, and check the order reverses.
    await page.ev(`document.querySelectorAll('#panel-dtc th')[2].click()`);
    const up = (await rows(page)).map(r => r[2]);
    await page.ev(`document.querySelectorAll('#panel-dtc th')[2].click()`);
    const down = (await rows(page)).map(r => r[2]);
    assert.deepEqual(down, [...up].reverse());
    assert.equal(await page.ev(`document.querySelectorAll('#panel-dtc th')[2].getAttribute('aria-sort')`), 'descending');

    // Export writes a CSV; check the matrix the export is built from.
    const matrix = await page.ev(`(() => { const t = document.querySelector('#panel-dtc table');
      return [...t.querySelectorAll('tr')].map(tr => [...tr.children].map(c => c.textContent)); })()`);
    assert.equal(matrix[0][0], 'Module');
    assert.equal(matrix.length, 5);
  });
}, { timeout: 60_000 });

test('DTCs: a silent module and a module that refuses both explain themselves', async () => {
  await withPage(async page => {
    await connect(page);
    await page.click('#tab-dtc');

    await selectModule(page, 'HCM');
    await page.click('#panel-dtc button');
    await page.waitFor('/failed/.test(document.getElementById("result").textContent)',
      { what: 'the silent-module message' });
    assert.match(await page.text('#result'), /no valid 19 02 response \(module silent or refused\)/);

    await selectModule(page, 'APIM');
    await page.click('#panel-dtc button');
    await page.waitFor('/securityAccessDenied/.test(document.getElementById("result").textContent)',
      { what: 'the NRC message' });
    assert.match(await page.text('#result'), /NRC 33 securityAccessDenied/);
    assert.match(await page.text('#result'), /Unlock the module first/);
  });
}, { timeout: 60_000 });

test('DTCs: a module with nothing stored says so instead of showing an empty grid', async () => {
  await withPage(async page => {
    await connect(page);
    await selectModule(page, 'PSCM');
    await page.click('#tab-dtc');
    await page.click('#panel-dtc button');
    await page.waitFor('/no DTCs stored/.test(document.getElementById("result").textContent)',
      { what: 'the empty result message' });
    assert.equal(await page.ev('document.querySelector("#panel-dtc .empty").hidden'), false);
  });
}, { timeout: 60_000 });

test('clearing one module confirms with Cancel focused and Escape cancels', async () => {
  await withPage(async page => {
    await connect(page);
    await selectModule(page, 'BCM');
    await page.click('#tab-dtc');

    await page.ev(`[...document.querySelectorAll('#panel-dtc button')]
      .find(b => b.textContent.startsWith('Clear DTCs on')).click()`);
    await page.waitFor('document.getElementById("dlg").open', { what: 'the confirm dialog' });
    assert.equal(await page.ev('document.activeElement.id'), 'dlg-cancel');
    assert.match(await page.text('#dlg-title'), /Clear DTCs/);
    assert.match(await page.text('#dlg-body'), /BCM \(body control\)/);
    assert.match(await page.text('#dlg-body'), /MK1T-14F094-AA|0x726/);

    await page.press('Escape');
    await page.waitFor('/Clear cancelled; nothing was sent\\./.test(document.getElementById("result").textContent)',
      { what: 'the cancel message' });
    assert.equal(await page.ev('document.getElementById("dlg").open'), false);
    // Focus came back to the button that opened it.
    assert.match(await page.ev('document.activeElement.textContent'), /Clear DTCs on this module/);

    // Now really clear, and watch it re-read.
    await page.ev(`[...document.querySelectorAll('#panel-dtc button')]
      .find(b => b.textContent.startsWith('Clear DTCs on')).click()`);
    await page.waitFor('document.getElementById("dlg").open');
    await page.click('#dlg-ok');
    await page.waitFor('/no DTCs stored|shown/.test(document.getElementById("result").textContent)',
      { what: 'the re-read after clearing' });
    assert.equal(await page.ev('document.querySelectorAll("#panel-dtc tbody tr").length'), 0);
  });
}, { timeout: 90_000 });

test('clear ALL needs a stronger, separate confirmation', async () => {
  await withPage(async page => {
    await connect(page);
    await page.click('#tab-dtc');
    await page.ev(`[...document.querySelectorAll('#panel-dtc button')]
      .find(b => b.textContent.startsWith('Clear ALL')).click()`);
    await page.waitFor('document.getElementById("dlg").open');

    assert.match(await page.text('#dlg-title'), /EVERY module/);
    assert.match(await page.text('#dlg-body'), /broadcast/);
    assert.match(await page.text('#dlg-body'), /nothing confirms it/);
    assert.equal(await page.ev('document.getElementById("dlg-ack").hidden'), false);
    assert.equal(await page.ev('document.getElementById("dlg-ok").disabled'), true);
    assert.equal(await page.ev('document.activeElement.id'), 'dlg-cancel');

    await page.click('#dlg-ack-box');
    assert.equal(await page.ev('document.getElementById("dlg-ok").disabled'), false);
    await page.click('#dlg-ok');
    await page.waitFor('/Broadcast sent/.test(document.getElementById("result").textContent)',
      { what: 'the broadcast result' });
    assert.match(await page.text('#result'), /HS-CAN, MS-CAN/);
    assert.match(await page.text('#result'), /Nothing confirms it/);
  });
}, { timeout: 60_000 });

test('DIDs: validation, read, and the names that need definitions', async () => {
  await withPage(async page => {
    await connect(page);
    await selectModule(page, 'BCM');
    await page.click('#tab-dids');

    const setDids = v => page.ev(`(() => { const i = document.querySelector('#panel-dids input[type=text]');
      i.value = ${JSON.stringify(v)}; })()`);
    const read = () => page.ev(`[...document.querySelectorAll('#panel-dids button')]
      .find(b => b.textContent === 'Read').click()`);

    await setDids('F18 F188');
    await read();
    assert.match(await page.text('#result'), /F18: not a 2-byte DID \(expected 4 hex digits\)/);
    assert.equal(await page.ev('document.querySelectorAll("#panel-dids tbody tr").length'), 0);

    await setDids('DE00-F000');
    await read();
    assert.match(await page.text('#result'), /keep a range under 1024/);

    await setDids('DE04-DE00');
    await read();
    assert.match(await page.text('#result'), /the range ends before it starts/);

    await setDids('DE00-DE04 F188');
    await read();
    await page.waitFor('document.querySelectorAll("#panel-dids tbody tr").length === 6',
      { what: 'six DID rows' });
    const table = await rows(page);
    assert.deepEqual(table.map(r => r[1]), ['DE00', 'DE01', 'DE02', 'DE03', 'DE04', 'F188']);
    assert.equal(table[0][3], '1');
    assert.equal(table[0][4], '01');
    assert.equal(table[2][2], 'Coil current limit');     // name from the definitions
    assert.match(await page.text('#result'), /6 of 6 DID\(s\) answered/);
  });
}, { timeout: 60_000 });

test('DIDs: a write reads first, shows old -> new, and reports the read-back', async () => {
  await withPage(async page => {
    await connect(page);
    await selectModule(page, 'BCM');
    await page.click('#tab-dids');

    const write = (did, hex) => page.ev(`(() => {
      const inputs = [...document.querySelectorAll('#panel-dids input')];
      document.querySelector('#panel-dids input.hex[placeholder=DID]').value = ${JSON.stringify(did)};
      [...document.querySelectorAll('#panel-dids input')]
        .find(i => i.placeholder === 'new bytes, hex').value = ${JSON.stringify(hex)};
      [...document.querySelectorAll('#panel-dids button')]
        .find(b => b.textContent.startsWith('Write one DID')).click();
      return inputs.length; })()`);

    // Bad input never reaches the worker.
    await write('DE0', '01');
    assert.match(await page.text('#result'), /not a 2-byte DID/);
    await write('DE01', '0A1');
    assert.match(await page.text('#result'), /odd number of hex digits/);

    // Good write: the dialog shows the old bytes read a moment ago.
    await write('DE01', '0014');
    await page.waitFor('document.getElementById("dlg").open', { what: 'the write dialog' });
    assert.equal(await page.ev('document.activeElement.id'), 'dlg-cancel');
    assert.match(await page.text('#dlg-title'), /Write DID DE01/);
    assert.match(await page.text('#dlg-body'), /old {2}00 05/);
    assert.match(await page.text('#dlg-body'), /new {2}00 14/);
    assert.match(await page.text('#dlg-body'), /BCM \(body control\)/);
    await page.click('#dlg-ok');
    await page.waitFor('/read back/.test(document.getElementById("result").textContent)',
      { what: 'the read-back result' });
    assert.match(await page.text('#result'), /DID DE01 now reads 00 14/);

    // A length change is called out before anything is sent.
    await write('DE01', '14');
    await page.waitFor('document.getElementById("dlg").open');
    assert.match(await page.text('#dlg-body'), /length changes from 2 to 1 byte/);
    await page.click('#dlg-cancel');
    await page.waitFor('/Write cancelled; nothing was sent\\./.test(document.getElementById("result").textContent)',
      { what: 'the write-cancel message' });

    // DE03 accepts the write but reads back the old value: say so plainly.
    await write('DE03', '20');
    await page.waitFor('document.getElementById("dlg").open');
    await page.click('#dlg-ok');
    await page.waitFor('/does NOT match/.test(document.getElementById("result").textContent)',
      { what: 'the mismatch message' });
    assert.match(await page.text('#result'), /wrote 20, read 7F/);
  });
}, { timeout: 120_000 });

test('DIDs: a write is refused while the tab is in the background', async () => {
  await withPage(async page => {
    await connect(page);
    await selectModule(page, 'BCM');
    await page.click('#tab-dids');
    await page.ev(`Object.defineProperty(document, 'hidden', { get: () => true, configurable: true })`);
    const ok = await page.ev(`(async () => {
      const r = await app.run({ label: 'Write DID DE01', op: 'did_write',
        args: { module: { txid: 0x726 }, did: 0xde01, hex: '0001', session: null, level: null },
        write: true });
      return r === undefined; })()`);
    assert.equal(ok, true);
    assert.match(await page.text('#result'), /background. Bring it to the front before writing/);
  });
}, { timeout: 60_000 });

test('DIDs: poll runs until Stop, and Stop is reported as stopped', async () => {
  await withPage(async page => {
    await connect(page);
    await selectModule(page, 'BCM');
    await page.click('#tab-dids');
    await page.ev(`(() => {
      document.querySelector('#panel-dids input[type=text]').value = 'DE02';
      document.querySelector('#panel-dids input[type=number]').value = '0';
      [...document.querySelectorAll('#panel-dids button')].find(b => b.textContent === 'Poll').click();
    })()`);
    await page.waitFor('document.querySelectorAll("#panel-dids tbody tr").length > 3',
      { what: 'poll rows' });
    assert.equal(await page.ev('document.getElementById("stop").disabled'), false);
    await page.click('#stop');
    await page.waitFor('document.getElementById("stop").disabled', { what: 'the poll to end' });
    assert.match(await page.text('#result'), /Poll ended after \d+ round\(s\) — stopped/);
    // "changes only" is on, so DE02 (which moves each round) is the only DID logged.
    const table = await rows(page);
    assert.ok(table.length > 3);
    assert.ok(table.every(r => r[1] === 'DE02'));
  }, { query: PAGE });
}, { timeout: 60_000 });

test('reset asks first and names the module', async () => {
  await withPage(async page => {
    await connect(page);
    await selectModule(page, 'PSCM');
    await page.click('#tab-dids');
    await page.ev(`[...document.querySelectorAll('#panel-dids button')]
      .find(b => b.textContent.startsWith('Reset module')).click()`);
    await page.waitFor('document.getElementById("dlg").open');
    assert.match(await page.text('#dlg-body'), /PSCM \(electric power steering\)/);
    assert.match(await page.text('#dlg-body'), /stops answering for a few seconds/);
    await page.click('#dlg-ok');
    await page.waitFor('/accepted the reset/.test(document.getElementById("result").textContent)',
      { what: 'the reset result' });
  });
}, { timeout: 60_000 });

test('definitions load on first use, once, without asking', async () => {
  await withPage(async page => {
    await connect(page);
    await selectModule(page, 'BCM');
    assert.match(await page.text('#defsstate'), /load when needed/);
    assert.equal(await page.ev('document.getElementById("defsload").hidden'), true);
    await page.click('#tab-dtc');
    await page.click('#panel-dtc button');
    await page.waitFor('document.querySelector("#defsstate progress") !== null',
      { what: 'the download progress bar' });
    assert.equal(await page.ev('document.getElementById("dlg").open'), false);
    await page.waitFor('document.querySelectorAll("#panel-dtc tbody tr").length > 0', { what: 'the DTC rows' });
    assert.equal(await page.text('#defsstate'), 'Definitions: loaded');
    const table = await rows(page);
    assert.match(table[0][5], /Driver Door Ajar Switch|Lost Communication/);

    await idle(page);
    await page.click('#panel-dtc button');
    await idle(page);
    assert.equal(await page.ev('app.log.human.lines.filter(l => l.includes("definitions ready")).length'), 1);
  }, { query: PAGE });
}, { timeout: 90_000 });

test('a click while a tab is still loading the definitions waits instead of being refused', async () => {
  await withPage(async page => {
    await connect(page);
    await selectModule(page, 'BCM');
    await page.click('#tab-ccc');                         // opening it starts the load
    await page.waitFor('document.querySelector("#defsstate progress") !== null', { what: 'the load' });
    assert.equal(await page.ev('app.state.busy'), false);
    await page.ev(`[...document.querySelectorAll('#panel-ccc button')]
      .find(b => b.textContent.startsWith('Read CCC')).click()`);
    await waitDialog(page, 'Read the central configuration');
    assert.equal(await page.text('#defsstate'), 'Definitions: loaded');
    await closeDialog(page);
  }, { query: PAGE });
}, { timeout: 60_000 });

test('without definitions, reads still work and Retry is offered; what needs them stops', async () => {
  await withPage(async page => {
    await connect(page);
    await selectModule(page, 'BCM');
    await page.click('#tab-dtc');
    await page.click('#panel-dtc button');
    await page.waitFor('document.querySelectorAll("#panel-dtc tbody tr").length > 0', { what: 'DTCs without text' });
    assert.equal((await rows(page))[0][5], '');
    assert.equal(await page.ev('document.getElementById("defsload").hidden'), false);
    assert.equal(await page.text('#defsload'), 'Retry');
    await idle(page);
    await page.click('#tab-config');
    await page.ev(`[...document.querySelectorAll('#panel-config button')]
      .find(b => b.textContent === 'Suggest definitions').click()`);
    await page.waitFor('!app.state.busy && /404/.test(document.getElementById("result").textContent)',
      { what: 'the reason' });
    assert.equal(await page.ev('document.querySelectorAll("#panel-config .cfgrow").length'), 0);
  }, { query: `${FAST}%26nodefs=1` });
}, { timeout: 60_000 });

test('an adapter that disappears mid-session says what to do', async () => {
  await withPage(async page => {
    await connect(page);
    await page.ev('app.rpc.call("__lost", {})');
    await page.waitFor('!document.getElementById("lostwarn").hidden', { what: 'the adapter-lost banner' });
    assert.match(await page.text('#lostwarn'), /Adapter lost: serial port closed.*press Connect again/);
    assert.equal(await page.ev('document.getElementById("conn").textContent'), 'Not connected');
    assert.equal(await page.ev('document.getElementById("disconnect").disabled'), true);
  });
});

test('a dead worker is reported instead of silently doing nothing', async () => {
  await withPage(async page => {
    page.allow(/mock worker crash/);
    await page.ev('app.rpc.call("__crash", {})');
    await page.waitFor('!document.getElementById("lostwarn").hidden', { what: 'the worker-crash banner' });
    assert.match(await page.text('#lostwarn'), /worker stopped.*Reload the page/s);
    assert.equal(await page.ev('document.getElementById("connect").disabled'), true);
  });
});

test('settings survive a reload: adapter, override, module, tab and the DID list', async () => {
  await withPage(async page => {
    await page.ev(`(() => {
      const o = document.getElementById('busoverride');
      o.value = 'MS-CAN'; o.dispatchEvent(new Event('change'));
    })()`);
    await selectModule(page, 'TCM');
    await page.click('#tab-dids');
    await page.ev(`(() => { const i = document.querySelector('#panel-dids input[type=text]');
      i.value = 'DE00 DE01'; i.dispatchEvent(new Event('keydown')); })()`);
    // The list is remembered when it is used, so read once.
    await connect(page);
    await page.ev(`[...document.querySelectorAll('#panel-dids button')]
      .find(b => b.textContent === 'Read').click()`);
    await page.waitFor('document.getElementById("stop").disabled');

    await page.goto(server.base + FAST);
    await page.waitFor('document.getElementById("module").options.length > 1');
    assert.equal(await page.ev('document.getElementById("busoverride").value'), 'MS-CAN');
    assert.match(await page.ev('document.getElementById("module").selectedOptions[0].textContent'), /TCM/);
    assert.equal(await page.ev('document.querySelector("#tab-dids").getAttribute("aria-selected")'), 'true');
    assert.equal(await page.ev('document.querySelector("#panel-dids input[type=text]").value'), 'DE00 DE01');
  }, { keepStorage: false });
}, { timeout: 90_000 });

test('the log panel copes with 50 000 trace lines and keeps all of them for download', async () => {
  await withPage(async page => {
    const t0 = Date.now();
    await page.ev('app.rpc.call("__flood", { n: 50000 })');
    await page.waitFor('app.log.trace.lines.length >= 50000', { what: '50 000 trace lines', timeout: 120_000 });
    const elapsed = Date.now() - t0;

    await page.click('#logview-trace');
    const stats = await page.ev(`(() => ({
      kept: app.log.trace.lines.length,
      dropped: app.log.trace.dropped,
      inDom: document.getElementById('logbody').textContent.split('\\n').length,
      note: document.getElementById('logcount').textContent,
      textLines: app.log.trace.text.split('\\n').length,
    }))()`);
    assert.equal(stats.kept, 50_000);
    assert.equal(stats.dropped, 0);
    assert.equal(stats.inDom, 2000, 'only the tail belongs in the DOM');
    assert.equal(stats.textLines, 50_000, 'Copy and Download must still see everything');
    assert.match(stats.note, /showing last 2000 of 50000 lines/);

    // The page must still repaint promptly with that much text around.
    const frame = await page.ev(`(async () => { const t = performance.now();
      await new Promise(r => requestAnimationFrame(r));
      await new Promise(r => requestAnimationFrame(r));
      return performance.now() - t; })()`);
    assert.ok(frame < 400, `two frames took ${frame} ms`);
    assert.ok(elapsed < 120_000, `the flood took ${elapsed} ms`);

    // Autoscroll pauses when the user scrolls up, and resumes at the bottom.
    await page.ev(`(() => { const b = document.getElementById('logbody'); b.scrollTop = 0;
      b.dispatchEvent(new Event('scroll')); })()`);
    assert.equal(await page.ev('document.getElementById("logfollow").textContent'), 'Paused');
    await page.ev(`(() => { const b = document.getElementById('logbody');
      b.scrollTop = b.scrollHeight; b.dispatchEvent(new Event('scroll')); })()`);
    assert.equal(await page.ev('document.getElementById("logfollow").textContent'), 'Following');
  });
}, { timeout: 180_000 });

test('the log panel collapses, clears and keeps the two streams apart', async () => {
  await withPage(async page => {
    await connect(page);
    assert.match(await page.ev('app.log.human.text'), /adapter open: ELS27/);
    // Something has to be on the bus before there is a trace to look at.
    await page.ev(`app.run({ label: 'Read DIDs', op: 'did_read',
      args: { module: { txid: 0x726 }, dids: [0xf188], session: null, level: null } })`);
    await page.click('#logview-trace');
    await page.waitFor('/22F188/.test(document.getElementById("logbody").textContent)',
      { what: 'trace lines in the panel' });
    await page.click('#logclear');
    assert.equal(await page.ev('app.log.trace.lines.length'), 0);
    assert.ok((await page.ev('app.log.human.lines.length')) > 0, 'clearing the trace must keep the log');
    await page.click('#logcollapse');
    assert.equal(await page.ev('document.getElementById("logpanel").classList.contains("collapsed")'), true);
    assert.equal(await page.ev('document.getElementById("logcollapse").textContent'), 'Show');
  });
}, { timeout: 60_000 });

test('the tab strip and the tables are usable from the keyboard alone', async () => {
  await withPage(async page => {
    await page.ev('document.getElementById("tab-modules").focus()');
    await page.press('ArrowRight');
    assert.equal(await page.ev('document.activeElement.id'), 'tab-dtc');
    assert.equal(await page.ev('document.querySelector("#panel-dtc").hidden'), false);
    await page.press('ArrowRight');
    assert.equal(await page.ev('document.activeElement.id'), 'tab-dids');
    await page.press('ArrowRight');
    assert.equal(await page.ev('document.activeElement.id'), 'tab-config');
    await page.press('ArrowRight');
    assert.equal(await page.ev('document.activeElement.id'), 'tab-ccc');
    await page.press('ArrowRight');
    assert.equal(await page.ev('document.activeElement.id'), 'tab-files');
    await page.press('ArrowRight');       // wraps
    assert.equal(await page.ev('document.activeElement.id'), 'tab-modules');

    // Arrow keys move the row selection in the modules table.
    await page.ev(`(() => { const tr = document.querySelector('#panel-modules tbody tr');
      tr.children[0].click(); tr.focus(); })()`);
    const first = await page.ev('document.activeElement.children[0].textContent');
    await page.press('ArrowDown');
    const second = await page.ev('document.activeElement.children[0].textContent');
    assert.notEqual(first, second);
    assert.equal(await page.ev('document.activeElement.getAttribute("aria-selected")'), 'true');
    // Right moves the cell marker without changing the row.
    await page.press('ArrowRight');
    assert.equal(await page.ev('document.activeElement.children[1].classList.contains("cellsel")'), true);
  });
}, { timeout: 60_000 });

test('the results table fills its panel instead of leaving the space blank', async () => {
  await withPage(async page => {
    await connect(page);
    await selectModule(page, 'BCM');
    await page.click('#tab-dtc');
    await page.click('#panel-dtc button');
    await page.waitFor('document.querySelectorAll("#panel-dtc tbody tr").length > 0');
    await idle(page);
    const m = await page.ev(`(() => {
      const r = s => { const e = document.querySelector(s); const b = e.getBoundingClientRect();
        return { h: Math.round(b.height), top: Math.round(b.top), bottom: Math.round(b.bottom) }; };
      return { main: r('#main'), panels: r('#panels'), panel: r('#panel-dtc'),
               wrap: r('#panel-dtc .tablewrap'), hint: r('#panel-dtc .hint') };
    })()`);
    assert.ok(m.panels.h > m.main.h - 60, `#panels ${m.panels.h} should fill #main ${m.main.h}`);
    assert.ok(m.panel.h > m.panels.h - 4, `panel ${m.panel.h} should fill #panels ${m.panels.h}`);
    assert.ok(m.hint.bottom > m.panel.bottom - 40,
      `the hint should sit at the bottom of the panel, not under a short table (${JSON.stringify(m)})`);
  });
}, { timeout: 60_000 });

// ---------------------------------------------------------------- tranche B

/** Pick a definition in the Configuration tab and wait for its rows. */
async function cfgDefinition(page, { expect = 1522 } = {}) {
  await page.click('#tab-config');
  await page.ev(`[...document.querySelectorAll('#panel-config button')]
    .find(b => b.textContent === 'Suggest definitions').click()`);
  await page.waitFor(`document.querySelectorAll('#panel-config .cfgrow').length === ${expect}`,
    { what: `${expect} configuration rows` });
}

const cfgRead = page => settle(page, `[...document.querySelectorAll('#panel-config button')]
    .find(b => b.textContent === 'Read shown DIDs').click()`,
'read \\d+ of \\d+ DID\\(s\\)');

test('Configuration: the definition picker says how it matched and warns when it is a guess', async () => {
  await withPage(async page => {
    await connect(page);
    await selectModule(page, 'BCM');
    await page.click('#tab-config');

    // Without an Identify there is no F110, so every candidate is a guess.
    await page.ev(`[...document.querySelectorAll('#panel-config button')]
      .find(b => b.textContent === 'Suggest definitions').click()`);
    await page.waitFor('document.querySelectorAll("#panel-config .cfgrow").length > 0');
    let note = await page.text('#cfgdefnote');
    assert.match(note, /VERIFY before writing/);
    assert.match(note, /not an exact F110 match/);

    // Identify first, and the same definition is now an exact match.
    await settle(page, `[...document.querySelectorAll('#panel-config button')]
      .find(b => b.textContent === 'Identify module').click()`, 'its exact definition|did not answer');
    assert.match(await page.text('#cfgident'), /F110: MK1T-14C204-AC/);
    await page.waitFor('/exact F110 match/.test(document.getElementById("cfgdefnote").textContent)',
      { what: 'the exact-match note' });
    note = await page.text('#cfgdefnote');
    assert.doesNotMatch(note, /VERIFY/);

    // Search finds definitions by spec too.
    await page.ev(`(() => {
      const s = document.getElementById('cfgsearch');
      s.value = '14C026';
      [...document.querySelectorAll('#panel-config button')].find(b => b.textContent === 'Search').click();
    })()`);
    await page.waitFor('document.querySelectorAll("#panel-config .cfgrow").length === 24',
      { what: 'the IPC definition' });
  });
}, { timeout: 90_000 });

/** BCM with its definition, a few DIDs read and one list field changed. */
const cfgFilter = (page, text) => page.ev(`(() => { const f = document.getElementById('cfgfilter');
  f.value = ${JSON.stringify(text)}; f.dispatchEvent(new Event('input')); })()`);
async function cfgWithEdit(page) {
  await selectModule(page, 'BCM');
  await cfgDefinition(page);
  await cfgFilter(page, 'Wireless charging — Charger enable');
  await cfgRead(page);
  await page.ev(`[...document.querySelectorAll('#panel-config .cfgrow')].find(x => !x.hidden)
    .querySelector('.cfghead').click()`);
  await page.waitFor('document.querySelector("#panel-config .cfgfield select") !== null', { what: 'the fields' });
  await page.ev(`(() => { const s = document.querySelector('#panel-config .cfgfield select');
    s.value = '3'; s.dispatchEvent(new Event('change')); })()`);
  await page.waitFor('document.querySelector("#panel-config .cfgrow.changed") !== null', { what: 'the edit' });
}

test('Configuration: Identify picks and loads the best definition by itself', async () => {
  await withPage(async page => {
    await connect(page);
    await selectModule(page, 'BCM');
    await page.click('#tab-config');
    await settle(page, `[...document.querySelectorAll('#panel-config button')]
      .find(b => b.textContent === 'Identify module').click()`, 'its exact definition');
    assert.equal(await page.ev('document.querySelectorAll("#panel-config .cfgrow").length'), 1522);
    assert.equal(await page.ev('document.getElementById("cfgdef").selectedIndex'), 0);
    assert.match(await page.text('#cfgdefnote'), /exact F110 match/);
  });
}, { timeout: 60_000 });

test('Configuration: values and edits stay with the module they came from', async () => {
  await withPage(async page => {
    await connect(page);
    await cfgWithEdit(page);                             // BCM: read, one unwritten edit
    const changed = () => page.ev('document.querySelectorAll("#panel-config .cfgrow.changed").length');
    assert.equal(await changed(), 1);
    await selectModule(page, 'IPC');
    assert.equal(await page.ev('document.querySelectorAll("#panel-config .cfgrow").length'), 0);
    await page.ev(`[...document.querySelectorAll('#panel-config button')]
      .find(b => b.textContent.startsWith('Write changed')).click()`);
    await page.waitFor('/Nothing changed/.test(document.getElementById("result").textContent)');

    // The other module's backup holds only what was read from it.
    await settle(page, `[...document.querySelectorAll('#panel-config button')]
      .find(b => b.textContent === 'Identify module').click()`, 'definition');
    await cfgFilter(page, '');
    const shown = await page.ev('document.querySelectorAll("#panel-config .cfgrow").length');
    await cfgRead(page);
    const n = await page.ev(`(async () => { const b = await import('./app/backup.js');
      return Object.keys((await b.latestForSession(0x720, 'config')).values).length; })()`);
    assert.ok(n > 0 && n <= shown, `${n} values in the IPC backup, ${shown} DIDs in its definition`);

    await cfgFilter(page, 'Wireless charging — Charger enable');
    await selectModule(page, 'BCM');                     // the edit is still there
    assert.equal(await page.ev('document.querySelectorAll("#panel-config .cfgrow").length'), 1522);
    await page.waitFor('document.querySelectorAll("#panel-config .cfgrow.changed").length === 1', { what: 'the edit again' });
  });
}, { timeout: 90_000 });

test('Configuration: 1522 DIDs load, only the visible ones are rendered, and the filter works', async () => {
  await withPage(async page => {
    await connect(page);
    await selectModule(page, 'BCM');
    const t0 = Date.now();
    await cfgDefinition(page);
    const built = Date.now() - t0;
    // Rows are filled by an observer, one frame after they are built.
    await page.waitFor('document.querySelector("#panel-config .cfgrow .did") !== null', { what: 'filled rows' });

    const stats = await page.ev(`(() => {
      const rows = [...document.querySelectorAll('#panel-config .cfgrow')];
      return {
        total: rows.length,
        filled: rows.filter(r => r.querySelector('.did')).length,
        fieldsBuilt: rows.filter(r => r.querySelector('.cfgfield')).length,
      }; })()`);
    assert.equal(stats.total, 1522);
    assert.ok(stats.filled > 5 && stats.filled < 200,
      `only the rows near the viewport should be filled, ${stats.filled} were`);
    assert.equal(stats.fieldsBuilt, 0, 'fields are built on expand, not up front');
    assert.ok(built < 20_000, `building the list took ${built} ms`);

    // Scrolling fills more rows.
    await page.ev('document.querySelector("#panel-config .cfglist").scrollTop = 6000');
    await page.waitFor(`[...document.querySelectorAll('#panel-config .cfgrow')]
      .filter(r => r.querySelector('.did')).length > ${stats.filled}`, { what: 'rows to fill in' });

    // config / data / all.
    await page.ev(`(() => { const s = document.getElementById('cfgview');
      s.value = 'config'; s.dispatchEvent(new Event('change')); })()`);
    const onlyConfig = await page.ev(`[...document.querySelectorAll('#panel-config .cfgrow')]
      .filter(r => !r.hidden).length`);
    assert.ok(onlyConfig > 900 && onlyConfig < 1522, `${onlyConfig} config DIDs`);

    await page.ev(`(() => { const s = document.getElementById('cfgview');
      s.value = 'all'; s.dispatchEvent(new Event('change'));
      const f = document.getElementById('cfgfilter');
      f.value = 'lane keeping'; f.dispatchEvent(new Event('input')); })()`);
    const filtered = await page.ev(`[...document.querySelectorAll('#panel-config .cfgrow')]
      .filter(r => !r.hidden).length`);
    assert.ok(filtered > 0 && filtered < 400, `${filtered} rows match "lane keeping"`);
    assert.match(await page.text('#panel-config .hint'), new RegExp(`${filtered} DID\\(s\\) shown of 1522`));
  });
}, { timeout: 180_000 });

test('Configuration: read, edit a field, see it highlighted, revert it', async () => {
  await withPage(async page => {
    await connect(page);
    await selectModule(page, 'BCM');
    await cfgDefinition(page);

    // Narrow to a handful of DIDs so the read is quick.
    await page.ev(`(() => { const f = document.getElementById('cfgfilter');
      f.value = 'Wireless charging — Charger enable'; f.dispatchEvent(new Event('input')); })()`);
    const shown = await page.ev(`[...document.querySelectorAll('#panel-config .cfgrow')]
      .filter(r => !r.hidden).length`);
    assert.ok(shown > 0 && shown < 300, `${shown} rows shown`);
    await cfgRead(page);
    assert.match(await page.text('#result'), /read \d+ of \d+ DID\(s\)/);
    assert.match(await page.text('#result'), /backup stored/);

    // Expand the first shown row and change its list field.
    await page.ev(`(() => { const r = [...document.querySelectorAll('#panel-config .cfgrow')]
      .find(x => !x.hidden); r.querySelector('.cfghead').click(); })()`);
    await page.waitFor('document.querySelector("#panel-config .cfgfield") !== null',
      { what: 'the fields of the expanded DID' });
    const before = await page.ev(`document.querySelector('#panel-config .cfgrow:not([hidden]) .raw').textContent`);
    await page.ev(`(() => { const s = document.querySelector('#panel-config .cfgfield select');
      s.value = '3'; s.dispatchEvent(new Event('change')); })()`);
    await page.waitFor('document.querySelector("#panel-config .cfgrow.changed") !== null',
      { what: 'the changed highlight' });
    assert.match(await page.text('#panel-config .cfgrow.changed .st'), /MODIFIED/);
    const after = await page.ev(`document.querySelector('#panel-config .cfgrow.changed .raw').textContent`);
    assert.notEqual(before, after);
    assert.match(await page.text('#result'), /not written yet/);

    // Revert puts the module's value back.
    await page.ev(`[...document.querySelectorAll('#panel-config button')]
      .find(b => b.textContent === 'Revert edits').click()`);
    await page.waitFor('document.querySelector("#panel-config .cfgrow.changed") === null',
      { what: 'the highlight to clear' });
    assert.equal(await page.ev(`document.querySelector('#panel-config .cfgrow:not([hidden]) .raw').textContent`),
      before);
    assert.match(await page.text('#result'), /Reverted \d+ DID\(s\)/);
  });
}, { timeout: 180_000 });

test('Configuration: a write with no backup of this module is refused', async () => {
  await withPage(async page => {
    await connect(page);
    await selectModule(page, 'BCM');
    await cfgDefinition(page);
    await page.ev(`(() => { const f = document.getElementById('cfgfilter');
      f.value = 'Wireless charging \u2014 Charger enable'; f.dispatchEvent(new Event('input')); })()`);

    // Put a value in the editor by hand, without ever reading the module.
    await page.ev(`(() => { const r = [...document.querySelectorAll('#panel-config .cfgrow')]
      .find(x => !x.hidden); r.querySelector('.cfghead').click(); })()`);
    await page.ev(`[...document.querySelectorAll('#panel-config button')]
      .find(b => b.textContent.startsWith('Edit raw hex')).click()`);
    await page.waitFor('document.getElementById("dlg").open', { what: 'the raw hex dialog' });
    await page.ev(`document.querySelector('#dlg-body input').value = '03000000'`);
    await page.click('#dlg-ok');
    await page.waitFor('document.querySelector("#panel-config .cfgrow.changed") !== null',
      { what: 'the hand-entered value' });

    await page.ev(`[...document.querySelectorAll('#panel-config button')]
      .find(b => b.textContent.startsWith('Write changed')).click()`);
    await page.waitFor('document.getElementById("dlg").open', { what: 'the refusal dialog' });
    assert.match(await page.text('#dlg-title'), /No backup, no write/);
    assert.match(await page.text('#dlg-body'), /Nothing has been read from BCM \(body control\) in this session/);
    assert.match(await page.text('#dlg-body'), /Press "Read shown DIDs" first/);
    assert.equal(await page.ev('document.getElementById("dlg-cancel").hidden'), true);
    await page.click('#dlg-ok');
    await page.waitFor('/Write refused: no backup of this module from this session/'
      + '.test(document.getElementById("result").textContent)', { what: 'the refusal' });
    // Nothing reached the bus.
    assert.equal(await page.ev('app.log.trace.lines.filter(l => /2E/.test(l)).length'), 0);
  });
}, { timeout: 180_000 });

test('Configuration: write plans, confirms with field names, reports per-DID read-back', async () => {
  await withPage(async page => {
    await connect(page);
    await selectModule(page, 'BCM');
    await cfgDefinition(page);
    await page.ev(`(() => { const f = document.getElementById('cfgfilter');
      f.value = 'Wireless charging — Charger enable'; f.dispatchEvent(new Event('input')); })()`);

    // Writing before anything has been read is refused: no backup exists.
    await page.ev(`(() => {
      const r = [...document.querySelectorAll('#panel-config .cfgrow')].find(x => !x.hidden);
      r.querySelector('.cfghead').click(); })()`);
    await page.waitFor('document.querySelector("#panel-config .cfgfield") !== null');
    assert.equal(await page.ev('document.querySelector("#panel-config .cfgfield select") !== null'), true);

    await cfgRead(page);
    await page.ev(`(() => { const s = document.querySelector('#panel-config .cfgfield select');
      s.value = '3'; s.dispatchEvent(new Event('change')); })()`);
    await page.waitFor('document.querySelector("#panel-config .cfgrow.changed") !== null');

    await page.ev(`[...document.querySelectorAll('#panel-config button')]
      .find(b => b.textContent.startsWith('Write changed')).click()`);
    await page.waitFor('document.getElementById("dlg").open', { what: 'the write dialog' });
    const body = await page.text('#dlg-body');
    assert.match(body, /BCM \(body control\)/);
    assert.match(body, /old /);
    assert.match(body, /new /);
    assert.match(body, /Charger enable/, 'the dialog must name the field that moves');
    assert.match(body, /Backup: \d+ DID\(s\) read at/);
    assert.equal(await page.ev('document.activeElement.id'), 'dlg-cancel');

    await page.click('#dlg-ok');
    await page.waitFor('/written and verified|did not verify/.test(document.getElementById("result").textContent)',
      { what: 'the write result' });
    assert.match(await page.text('#result'), /1 DID\(s\) written and verified/);

    // It then offers the reset that makes the module apply the change.
    await page.waitFor('document.getElementById("dlg").open', { what: 'the reset offer' });
    assert.match(await page.text('#dlg-title'), /Reset the module\?/);
    await page.click('#dlg-cancel');
    await page.waitFor('/Reset the module yourself/.test(document.getElementById("result").textContent)');
  });
}, { timeout: 180_000 });

test('Configuration: a refused DID and a read-back mismatch are both reported', async () => {
  await withPage(async page => {
    await connect(page);
    await selectModule(page, 'BCM');
    await cfgDefinition(page);
    // DE05 is refused on write, DE08 takes the write but keeps its old value.
    await page.ev(`(() => { const f = document.getElementById('cfgfilter');
      f.value = 'parameter'; f.dispatchEvent(new Event('input')); })()`);
    const res = await page.ev(`(async () => {
      const app2 = globalThis.app;
      return app2.run({ label: 'read', op: 'cfg_read', args: { module: { txid: 0x726 },
        defId: 'bcm-14c204-ac', dids: [0xde05, 0xde08], session: 'auto', level: null } });
    })()`);
    assert.equal(res.ok, 2);

    const out = await page.ev(`(async () => {
      const plan = await app.rpc.call('cfg_plan', { module: { txid: 0x726 }, defId: 'bcm-14c204-ac',
        orig: { DE05: '00000000', DE08: '00000000' },
        cur:  { DE05: '01020304', DE08: '05060708' }, session: 'auto', level: 'auto' });
      const evs = [];
      const r = await app.rpc.call('cfg_write', { module: { txid: 0x726 }, plan },
        ev => evs.push(ev));
      return { r, evs };
    })()`);
    const de05 = out.evs.find(e => e.did === 0xde05);
    const de08 = out.evs.find(e => e.did === 0xde08);
    assert.equal(de05.ok, false, 'DE05 must be refused');
    assert.match(de05.reply, /NRC 31/);
    assert.equal(de08.ok, true);
    assert.equal(de08.match, false, 'DE08 must report a read-back mismatch');
    assert.deepEqual(out.r.failed, ['DE05', 'DE08']);
  });
}, { timeout: 180_000 });

test('Configuration: UCDS XML round-trips and loading only fills the editor', async () => {
  await withPage(async page => {
    await connect(page);
    await selectModule(page, 'BCM');
    await cfgDefinition(page, { expect: 1522 });
    await page.ev(`(() => { const f = document.getElementById('cfgfilter');
      f.value = 'Wireless charging — Charger enable'; f.dispatchEvent(new Event('input')); })()`);
    await cfgRead(page);

    const xml = await page.ev(`(async () => {
      const r = await app.rpc.call('xml_direct_save', { short: 'BCM',
        values: { DE00: 'AABBCCDD' }, vin: 'WMOCK0VIN00000042', model: 'C1MCA', year: 2015 });
      return r.text; })()`);
    assert.match(xml, /<DID id="DE00">AABBCCDD<\/DID>/);

    // Feed it back through the tab's own loader path and check nothing is sent.
    const before = await page.ev('app.log.trace.lines.length');
    const loaded = await page.ev(`(async () => {
      const r = await app.rpc.call('xml_direct_load', { text: ${JSON.stringify(xml)} });
      return r.values; })()`);
    assert.equal(loaded.DE00, 'AABBCCDD');
    assert.equal(await page.ev('app.log.trace.lines.length'), before,
      'loading a file must not put anything on the bus');
  });
}, { timeout: 180_000 });

test('Central config: the read dialog says what it does to the module', async () => {
  await withPage(async page => {
    await connect(page);
    await selectModule(page, 'BCM');
    await page.click('#tab-ccc');
    assert.match(await page.text('#panel-ccc .banner'),
      /Writing from the browser has not been tested on a real module yet\./);

    await page.ev(`[...document.querySelectorAll('#panel-ccc button')]
      .find(b => b.textContent.startsWith('Read CCC')).click()`);
    await page.waitFor('document.getElementById("dlg").open', { what: 'the CCC read dialog' });
    const body = await page.text('#dlg-body');
    assert.match(body, /programming mode/);
    assert.match(body, /bootloader \(SBL\) into its RAM/);
    assert.match(body, /reset the module/);
    assert.match(body, /Nothing is erased or written/);
    assert.match(body, /SBL_BCM_mock\.vbf/);
    assert.equal(await page.ev('document.activeElement.id'), 'dlg-cancel');

    await page.click('#dlg-ok');
    await page.waitFor('/CCC read from BCM/.test(document.getElementById("result").textContent)',
      { what: 'the CCC to arrive' });
    assert.match(await page.text('#result'), /checksum OK/);
    assert.match(await page.text('#result'), /backup stored/);
    assert.match(await page.text('#cccinfo'), /CCC 512 bytes · VIN 'WMOCK0VIN00000042'/);
    assert.match(await page.text('#cccinfo'), /checksum OK/);
    // The definition was guessed and the blocks decoded.
    assert.match(await page.text('#cccdefnote'), /guessed: byte 0x000/);
    assert.equal(await page.ev('document.querySelectorAll("#panel-ccc .cfgrow").length'), 4);
  });
}, { timeout: 120_000 });

test('Central config: a field edit fixes the checksum and the write dialog lists every byte', async () => {
  await withPage(async page => {
    await connect(page);
    await selectModule(page, 'BCM');
    await page.click('#tab-ccc');
    await readCcc(page);

    // Expand the F106 block and switch lane keeping aid on.
    await page.ev(`(() => { const r = [...document.querySelectorAll('#panel-ccc .cfgrow')]
      .find(x => x.querySelector('.did').textContent === 'B4'); r.querySelector('.cfghead').click(); })()`);
    await page.waitFor(`[...document.querySelectorAll('#panel-ccc .cfgrow')]
      .find(x => x.querySelector('.did').textContent === 'B4')
      .querySelector('.cfgfield select') !== null`, { what: 'the F106 fields' });
    await page.ev(`(() => { const r = [...document.querySelectorAll('#panel-ccc .cfgrow')]
      .find(x => x.querySelector('.did').textContent === 'B4');
      const s = r.querySelector('.cfgfield select'); s.value = '3';
      s.dispatchEvent(new Event('change')); })()`);
    await page.waitFor('/2 byte\\(s\\) modified/.test(document.getElementById("cccinfo").textContent)',
      { what: 'the modified counter (the field byte plus the checksum)' });
    assert.match(await page.text('#cccinfo'), /checksum OK/,
      'the checksum must be fixed for the user');
    assert.match(await page.text('#panel-ccc .cfgrow.changed .st'), /MODIFIED/);

    await page.ev(`[...document.querySelectorAll('#panel-ccc button')]
      .find(b => b.textContent.startsWith('Write CCC')).click()`);
    await page.waitFor('document.getElementById("dlg").open', { what: 'the CCC write dialog' });
    const body = await page.text('#dlg-body');
    assert.match(body, /0x1A0 F106\[0\]: 00 -> 03/);
    assert.match(body, /Lane keeping aid \(block 4\)/);
    assert.match(body, /0x1FF/, 'the checksum byte also changes and must be listed');
    assert.match(body, /Writing from the browser has not been tested on a real module yet\./);
    assert.match(body, /Backup: 512 bytes/);
    assert.equal(await page.ev('document.getElementById("dlg-ok").disabled'), true,
      'the acknowledgement must be ticked first');
    await page.click('#dlg-ack-box');
    await page.click('#dlg-ok');
    await page.waitFor('/CCC written/.test(document.getElementById("result").textContent)',
      { what: 'the write to finish' });
    assert.match(await page.text('#result'), /The module was reset/);
  });
}, { timeout: 120_000 });

test('Central config: Stop is refused between erase and reset', async () => {
  await withPage(async page => {
    await connect(page);
    await selectModule(page, 'BCM');
    await page.click('#tab-ccc');
    await readCcc(page);
    await editCccField(page, '3');

    // Drive the real write and sample the Stop button at every stage.
    const stages = await page.ev(`(async () => {
      const out = [];
      const stop = document.getElementById('stop');
      [...document.querySelectorAll('#panel-ccc button')]
        .find(b => b.textContent.startsWith('Write CCC')).click();
      await new Promise(r => setTimeout(r, 50));
      document.getElementById('dlg-ack-box').click();
      document.getElementById('dlg-ok').click();
      const t0 = Date.now();
      while (Date.now() - t0 < 10000) {
        const job = document.getElementById('result').textContent;
        out.push([job, stop.disabled]);
        if (/CCC written/.test(job)) break;
        await new Promise(r => setTimeout(r, 25));
      }
      return out; })()`);
    const erase = stages.filter(([s]) => /^erase/.test(s));
    const write = stages.filter(([s]) => /^write|^verify/.test(s));
    assert.ok(erase.length, `the erase stage must be visible, saw ${JSON.stringify(stages.slice(0, 20))}`);
    assert.ok(erase.every(([, disabled]) => disabled), 'Stop must be refused during erase');
    assert.ok(write.every(([, disabled]) => disabled), 'Stop must stay refused until the reset');
  }, { query: PAGE });          // real delays, so every stage can be sampled
}, { timeout: 120_000 });

test('Central config: an erase failure keeps the image and offers Retry write', async () => {
  await withPage(async page => {
    await connect(page);
    await selectModule(page, 'BCM');
    await page.click('#tab-ccc');
    await readCcc(page);
    await editCccField(page, '3');
    await page.ev(`app.rpc.call('__ccc_fault', { fault: 'erase' })`);

    await page.ev(`[...document.querySelectorAll('#panel-ccc button')]
      .find(b => b.textContent.startsWith('Write CCC')).click()`);
    await page.waitFor('document.getElementById("dlg").open');
    await page.click('#dlg-ack-box');
    await page.click('#dlg-ok');
    await page.waitFor('/CCC write FAILED/.test(document.getElementById("result").textContent)',
      { what: 'the failure message' });
    assert.match(await page.text('#result'), /must be written again before it is used/);
    await page.waitFor('document.getElementById("dlg").open', { what: 'the failure dialog' });
    assert.match(await page.text('#dlg-body'), /half-written configuration/);
    await page.click('#dlg-ok');

    // The image survives and Retry write is on screen.
    await page.waitFor(`[...document.querySelectorAll('#panel-ccc button')]
      .some(b => b.textContent === 'Retry write' && !b.hidden)`, { what: 'the Retry button' });
    assert.match(await page.text('#cccinfo'), /modified/);

    // And it is still offered after a reload.
    await page.goto(server.base + FAST);
    await page.waitFor('document.getElementById("module").options.length > 1');
    await page.click('#tab-ccc');
    await page.waitFor(`[...document.querySelectorAll('#panel-ccc button')]
      .some(b => b.textContent === 'Retry write' && !b.hidden)`, { what: 'Retry after a reload' });
    assert.equal(await page.ev('document.getElementById("cccpending").hidden'), false);
    assert.match(await page.text('#cccpending'), /unfinished CCC write to BCM/);
    assert.match(await page.text('#cccpending'), /must be written again before it is used/);
  });
}, { timeout: 120_000 });

test('Central config: a failure mid-write says the module is half written', async () => {
  await withPage(async page => {
    await connect(page);
    await selectModule(page, 'BCM');
    await page.click('#tab-ccc');
    await readCcc(page);
    await editCccField(page, '3');
    await page.ev(`app.rpc.call('__ccc_fault', { fault: 'write' })`);
    await page.ev(`[...document.querySelectorAll('#panel-ccc button')]
      .find(b => b.textContent.startsWith('Write CCC')).click()`);
    await page.waitFor('document.getElementById("dlg").open');
    await page.click('#dlg-ack-box');
    await page.click('#dlg-ok');
    await page.waitFor('/CCC write FAILED/.test(document.getElementById("result").textContent)');
    assert.match(await page.ev('app.log.human.text'), /only half written/);
  });
}, { timeout: 120_000 });

test('backups: every read is stored, listed and downloadable', async () => {
  await withPage(async page => {
    await connect(page);
    await selectModule(page, 'BCM');
    await page.click('#tab-ccc');
    await readCcc(page);

    const stored = await page.ev(`(async () => {
      const m = await import('./app/backup.js');
      const all = await m.list({});
      return all.map(r => ({ kind: r.kind, txid: r.txid, bytes: (r.image || '').length / 2,
                             session: r.session === m.SESSION })); })()`);
    assert.equal(stored.length, 1);
    assert.deepEqual(stored[0], { kind: 'ccc', txid: 0x726, bytes: 512, session: true });

    await page.ev(`[...document.querySelectorAll('#panel-ccc button')]
      .find(b => b.textContent === 'Backups…').click()`);
    await page.waitFor('document.getElementById("dlg").open', { what: 'the backup list' });
    assert.match(await page.text('#dlg-body'), /ccc {2}BCM/);
    assert.match(await page.text('#dlg-body'), /512 bytes/);
    assert.match(await page.text('#dlg-body'), /this session/);
    assert.equal(await page.ev(`[...document.querySelectorAll('#dlg-body button')]
      .map(b => b.textContent).join(',')`), 'Download,Load into the editor');
    await page.click('#dlg-ok');
  });
}, { timeout: 120_000 });

test('backups: a CCC write refuses an image that was not read in this session', async () => {
  await withPage(async page => {
    await connect(page);
    await selectModule(page, 'BCM');
    await page.click('#tab-ccc');

    // Before anything is loaded the write button is off and says why.
    const btn = `[...document.querySelectorAll('#panel-ccc button')]
      .find(b => b.textContent.startsWith('Write CCC'))`;
    assert.equal(await page.ev(`${btn}.disabled`), true);
    assert.match(await page.ev(`${btn}.title`), /Read the CCC from the module or load a file first/);

    // Plant a backup from an earlier session and load it into the editor.
    await page.ev(`(async () => {
      const img = await app.rpc.call('ccc_read', { module: { txid: 0x726 },
        locate: await app.rpc.call('ccc_locate', { module: { txid: 0x726 } }) });
      const changed = await app.rpc.call('ccc_encode', { cccId: 'ccf-c1mca-2015',
        image: img.image, block: 4, field: 0, value: 3 });
      const db = await new Promise((res, rej) => {
        const q = indexedDB.open('vbflasher', 1);
        q.onupgradeneeded = () => {
          const os = q.result.createObjectStore('backups', { keyPath: 'id', autoIncrement: true });
          os.createIndex('txid', 'txid'); os.createIndex('when', 'when'); };
        q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
      await new Promise((res, rej) => {
        const t = db.transaction('backups', 'readwrite');
        t.objectStore('backups').add({ kind: 'ccc', txid: 0x726, short: 'BCM',
          name: 'BCM (body control)', image: changed.image,
          when: '2026-12-01T10:00:00.000Z', session: 'an-older-session' });
        t.oncomplete = res; t.onerror = () => rej(t.error); });
      db.close();
      return true; })()`);

    await page.ev(`[...document.querySelectorAll('#panel-ccc button')]
      .find(b => b.textContent === 'Backups…').click()`);
    await page.waitFor('document.getElementById("dlg").open', { what: 'the backup list' });
    assert.doesNotMatch(await page.text('#dlg-body'), /this session/);
    await page.ev(`[...document.querySelectorAll('#dlg-body button')]
      .find(b => b.textContent === 'Load into the editor').click()`);
    await page.waitFor('document.querySelectorAll("#panel-ccc .cfgrow").length === 4',
      { what: 'the loaded image to decode' });
    await editCccField(page, '1');        // a write needs an actual change

    // The image is there, but it was not read from the module in this session.
    assert.equal(await page.ev(`${btn}.disabled`), false);
    await page.ev(`${btn}.click()`);
    await page.waitFor('document.getElementById("dlg").open', { what: 'the refusal dialog' });
    assert.match(await page.text('#dlg-title'), /No backup, no write/);
    assert.match(await page.text('#dlg-body'), /Read the CCC from the module first/);
    assert.match(await page.text('#dlg-body'), /A file loaded from disk is not a backup/);
    await page.click('#dlg-ok');
    await page.waitFor('/Write refused: no backup of this module from this session/'
      + '.test(document.getElementById("result").textContent)', { what: 'the refusal' });
  });
}, { timeout: 120_000 });

/** Read the CCC through the real dialog. */
async function readCcc(page) {
  await page.ev(`[...document.querySelectorAll('#panel-ccc button')]
    .find(b => b.textContent.startsWith('Read CCC')).click()`);
  await waitDialog(page, 'Read the central configuration');
  await closeDialog(page, 'dlg-ok');
  await page.waitFor('document.querySelectorAll("#panel-ccc .cfgrow").length === 4',
    { what: 'the decoded CCC blocks' });
  await idle(page);
}

/** Set block 4 / field 0 (lane keeping aid) to `value`. */
async function editCccField(page, value) {
  await page.ev(`(() => { const r = [...document.querySelectorAll('#panel-ccc .cfgrow')]
    .find(x => x.querySelector('.did').textContent === 'B4'); r.querySelector('.cfghead').click(); })()`);
  await page.waitFor(`[...document.querySelectorAll('#panel-ccc .cfgrow')]
    .find(x => x.querySelector('.did').textContent === 'B4')
    .querySelector('.cfgfield select') !== null`);
  await page.ev(`(() => { const r = [...document.querySelectorAll('#panel-ccc .cfgrow')]
    .find(x => x.querySelector('.did').textContent === 'B4');
    const s = r.querySelector('.cfgfield select'); s.value = '${value}';
    s.dispatchEvent(new Event('change')); })()`);
  await page.waitFor('/modified/.test(document.getElementById("cccinfo").textContent)',
    { what: 'the modified counter' });
  await idle(page);
}

test('a worker that never answers is reported instead of leaving the page dead', async () => {
  const page = await Page.open(cdp);
  try {
    await page.goto(`${server.base}/index.html?mock&readyTimeout=2`
      + '&worker=test/fake-worker.mjs?silent=1');
    await page.waitFor('/has not started after 2 seconds/.test(document.getElementById("result").textContent)',
      { what: 'the startup watchdog', timeout: 20_000 });
    assert.match(await page.text('#result'), /the worker build is incomplete/);
    assert.match(await page.ev('app.log.human.text'), /silent for 2 s/);
    page.check();
  } finally {
    await page.close();
  }
}, { timeout: 60_000 });

// ---------------------------------------------------------------- real worker

test('the real worker, if it is present, either starts or says why', async () => {
  // The current page and worker from web/, with the staged runtime payload
  // (py/, pyodide/, defs/, sbl/) filled in from web/dist.
  const dist = path.join(ROOT, 'dist');
  const worker = path.join(ROOT, 'worker', 'worker.mjs');
  if (!fsSync.existsSync(worker)) {
    console.log('real worker: web/worker/worker.mjs does not exist — nothing to try');
    return;
  }
  if (!fsSync.existsSync(path.join(dist, 'pyodide', 'pyodide.mjs'))) {
    console.log('real worker: web/dist/pyodide is missing — run web/stage.py first');
    return;
  }
  const srv = await startServer(ROOT, dist);
  const outcomes = [];
  try {
    for (const csp of ['strict', 'loose']) {
      const page = await Page.open(cdp);
      try {
        // This reports what the real worker does; it never calls page.check(),
        // so console output is collected for the log instead of failing.
        await page.goto(`${srv.base}/index.html?mock&readyTimeout=45`
          + (csp === 'loose' ? '&csp=loose' : ''));
        const state = await page.waitFor(`(() => {
          const r = document.getElementById('result')?.textContent || '';
          if (/did not start|has not started/.test(r)) return 'failed: ' + r;
          if (/Ready/.test(r)) return 'ready: ' + r;
          return false; })()`, { timeout: 120_000, what: 'the real worker to start or fail' })
          .catch(() => 'stuck');
        const log = await page.ev('app.log.human.lines.slice(0, 30).join("\\n")');
        console.log(`real worker [CSP ${csp}]: ${state.split('.')[0]}`
          + `\n  page problems: ${page.problems.slice(0, 4).join(' | ') || 'none'}`
          + `\n  worker console: ${page.workerLog.slice(0, 8).join('\n                  ') || 'silent'}`
          + `\n  page log: ${log.replace(/\n/g, '\n            ') || '(empty)'}`);
        if (state.startsWith('ready')) {
          const n = await page.waitFor('app.state.modules.length',
            { timeout: 60_000, what: 'the module list' });
          console.log(`real worker [CSP ${csp}]: ${n} module profiles`);
          assert.ok(n > 0);
          if (csp === 'strict') {
            // Go further: the real worker's own mock adapter, through the page.
            await page.click('#connect');
            const chip = await page.waitFor(
              'document.getElementById("conn").classList.contains("ok") '
              + '&& document.getElementById("conn").textContent',
              { timeout: 60_000, what: 'the real worker to connect' }).catch(e => `FAILED: ${e.message}`);
            console.log(`real worker: connect -> ${chip}`);
            await selectModule(page, 'BCM');
            await page.click('#tab-dtc');
            await page.click('#panel-dtc button');
            const dtc = await page.waitFor(
              '!app.state.busy && document.getElementById("result").textContent',
              { timeout: 120_000, what: 'a DTC read through the real worker' })
              .catch(e => `FAILED: ${e.message}`);
            console.log(`real worker: read DTCs -> ${dtc}`);
            console.log(`real worker: trace lines ${await page.ev('app.log.trace.lines.length')}, `
              + `first ${JSON.stringify(await page.ev('app.log.trace.lines[0] ?? null'))}`);
          }
        }
        outcomes.push(`${csp}=${state.split(':')[0]}`);
      } finally {
        await page.close();
      }
    }
    console.log(`real worker outcomes: ${outcomes.join(', ')}`);
    // The page's job is to say something either way; a silent page is the bug.
    assert.ok(outcomes.every(o => !o.endsWith('stuck')),
      `the page must report the worker's state, got ${outcomes.join(', ')}`);
  } finally {
    srv.close();
  }
}, { timeout: 600_000 });

test('Configuration and Central config work end to end on the real worker', async t => {
  // The fake worker cannot show a mismatch between the page and web_api.py.
  // Here every click goes through the real worker, Python core and guard to the
  // emulated BCM.
  const dist = path.join(ROOT, 'dist');
  if (!fsSync.existsSync(path.join(dist, 'pyodide', 'pyodide.mjs'))) {
    t.skip('run web/stage.py first');
    return;
  }
  const srv = await startServer(ROOT, dist);
  const page = await Page.open(cdp);
  const press = (panel, text) => page.ev(`[...document.querySelectorAll('#panel-${panel} button')]
    .find(b => b.textContent.startsWith(${JSON.stringify(text)})).click()`);
  const result = (re, what) => page.waitFor(
    `!app.state.busy && ${re}.test(document.getElementById('result').textContent)`, { timeout: 60_000, what })
    .catch(async e => { throw new Error(`${e.message}; result: ${await page.text('#result')}; log: `
      + await page.ev('app.log.human.lines.slice(-8).join(" | ")')); });
  try {
    await page.goto(`${srv.base}/index.html?mock&readyTimeout=45`);
    await page.waitFor('app.state.modules.length', { timeout: 60_000 });
    await connect(page);
    await selectModule(page, 'BCM');

    // Configuration: identify, load the suggested definition, read one DID, change it, write it.
    await page.click('#tab-config');
    await press('config', 'Identify module');
    await page.waitFor('!app.state.busy && /DV6T/.test(document.getElementById("panel-config").textContent)',
      { timeout: 60_000, what: 'F111 in the tab' });
    await page.waitFor('document.querySelectorAll("#panel-config .cfgrow").length > 100',
      { timeout: 60_000, what: 'a real definition' });
    await page.ev(`(() => { const f = document.getElementById('cfgfilter');
      f.value = 'DE02'; f.dispatchEvent(new Event('input')); })()`);
    await press('config', 'Read shown');
    await result('/read \\d+ of \\d+/', 'the config read');
    await page.ev(`document.querySelector('#panel-config .cfgrow[data-did="${0xde02}"] .cfghead').click()`);
    await page.waitFor('document.querySelector("#panel-config .cfgfield select") !== null');
    assert.equal(await page.ev('document.querySelector("#panel-config .cfgfield select").value'), '1');
    await page.ev(`(() => { const s = document.querySelector('#panel-config .cfgfield select');
      s.value = '2'; s.dispatchEvent(new Event('change')); })()`);
    await page.waitFor('document.querySelector("#panel-config .cfgrow.changed") !== null');
    await press('config', 'Write changed');
    await waitDialog(page, 'Write configuration');
    assert.match(await page.text('#dlg-body'), /DE02[\s\S]*old 01\s+new 02/);
    await page.ev(`(() => { const a = document.getElementById('dlg-ack-box');
      if (!document.getElementById('dlg-ack').hidden && !a.checked) a.click(); })()`);
    await page.click('#dlg-ok');
    await page.waitFor('app.log.trace.lines.some(l => l.includes("-> 2EDE0202"))',
      { timeout: 60_000, what: 'the write on the bus' });
    await result('/verified/', 'the read-back');
    if (await page.ev('document.getElementById("dlg").open')) await closeDialog(page);

    // Central config: read, change one raw byte, write, read again.
    const readCcc = async () => {
      await press('ccc', 'Read CCC');
      await waitDialog(page, 'Read the central configuration');
      await page.click('#dlg-ok');
      await page.waitFor('!app.state.busy && !document.getElementById("dlg").open '
        + '&& document.querySelectorAll("#panel-ccc .cfgrow").length > 0', { timeout: 60_000, what: 'CCC blocks' });
      await idle(page);
    };
    await page.click('#tab-ccc');
    await readCcc();
    const sent = await page.ev('app.log.trace.lines.length');
    await page.ev(`[...document.querySelectorAll('#panel-ccc .cfgrow')].slice(0, 6)
      .forEach(r => r.querySelector('.cfghead').click())`);
    await page.waitFor('document.querySelector("#panel-ccc .cfgfield select") !== null', { what: 'a CCC list field' });
    await page.ev(`(() => { const s = document.querySelector('#panel-ccc .cfgfield select');
      const o = [...s.options].find(x => x.value !== s.value && x.value !== ''); s.value = o.value;
      s.dispatchEvent(new Event('change')); })()`);
    await page.waitFor('/modified/.test(document.getElementById("cccinfo").textContent)', { what: 'the edit' });
    await idle(page);
    await press('ccc', 'Write CCC');
    await waitDialog(page, 'Write central configuration');
    await page.ev('document.getElementById("dlg-ack-box").click()');
    await page.click('#dlg-ok');
    await page.waitFor(`app.log.trace.lines.slice(${sent}).some(l => l.includes('-> 31010304'))`,
      { timeout: 60_000, what: 'the finalise request' });
    await page.waitFor('!app.state.busy', { timeout: 60_000 });
    console.log(`real CCC write -> ${await page.text('#result')}`);
    assert.doesNotMatch(await page.text('#result'), /fail|again before|error/i);
    const erase = await page.ev(`app.log.trace.lines.slice(${sent}).filter(l => l.includes('-> 3101FF00'))
      .map(l => l.match(/3101FF00[0-9A-F]*/)[0])`);
    assert.deepEqual(erase, ['3101FF000000800000004000']);
    assert.deepEqual(page.problems.filter(x => !/favicon/.test(x)), []);
  } finally {
    await page.close();
    srv.close();
  }
}, { timeout: 300_000 });

// ---------------------------------------------------------------- screenshots
test('a second confirmation still opens right after the first was cancelled', async () => {
  // Regression: the reopen guard used to be cleared only in the dialog's
  // asynchronous close handler, so a confirmation raised in the same task as
  // the previous Cancel was silently dropped and the button looked dead.
  await withPage(async page => {
    await connect(page);
    await selectModule(page, 'BCM');
    await page.click('#tab-dtc');

    await page.ev(`[...document.querySelectorAll('#panel-dtc button')]
      .find(b => b.textContent.startsWith('Clear DTCs on')).click()`);
    await page.waitFor('document.getElementById("dlg").open');
    // Cancel and raise the next one without waiting in between.
    const opened = await page.ev(`(() => {
      document.getElementById('dlg-cancel').click();
      [...document.querySelectorAll('#panel-dtc button')]
        .find(b => b.textContent.startsWith('Clear ALL')).click();
      return document.getElementById('dlg').open; })()`);
    assert.equal(opened, true, 'the second dialog must open in the same task');
    assert.match(await page.text('#dlg-title'), /EVERY module/);
    await page.click('#dlg-cancel');
    await page.waitFor('/Broadcast cancelled/.test(document.getElementById("result").textContent)',
      { what: 'the broadcast-cancel message' });
  });
}, { timeout: 60_000 });

test("the first dialog's late close event does not cancel the second", async () => {
  await withPage(async page => {
    await connect(page);
    const r = await page.ev(`(async () => {
      const { confirmDialog } = await import('./app/dialog.js');
      const dlg = document.getElementById('dlg');
      const first = confirmDialog({ title: 'one' });
      dlg.close('ok');                                    // answered; its close event is still queued
      const second = confirmDialog({ title: 'two' });
      let settled = false; second.then(() => { settled = true; });
      await new Promise(r => setTimeout(r, 50));          // let the late event arrive
      const early = settled;
      document.getElementById('dlg-ok').click();
      return JSON.stringify([await first, early, await second]);
    })()`);
    assert.deepEqual(JSON.parse(r), [true, false, true]);
  });
}, { timeout: 60_000 });

test('screenshots', async () => {
  const shots = [];
  for (const dark of [false, true]) {
    for (const [w, h, size] of [[1280, 800, 'desktop'], [390, 844, 'phone']]) {
      const page = await Page.open(cdp, { width: w, height: h, dark });
      try {
        await page.goto(server.base + FAST);
        await page.ev('localStorage.clear()');
        await page.goto(server.base + FAST);
        await page.waitFor('document.getElementById("module").options.length > 1');
        const tag = `${size}-${dark ? 'dark' : 'light'}`;

        shots.push(await page.shot(`01-start-${tag}`));

        await connect(page);
        await page.click('[role=tabpanel]:not([hidden]) button');
        await page.waitFor('document.getElementById("stop").disabled', { timeout: 120_000 });
        shots.push(await page.shot(`02-modules-${tag}`));

        await selectModule(page, 'BCM');
        await page.click('#tab-dtc');
        await page.click('#panel-dtc button');
        await page.waitFor('document.querySelectorAll("#panel-dtc tbody tr").length > 0');
        await idle(page);
        shots.push(await page.shot(`03-dtc-${tag}`));

        await page.click('#tab-dids');
        await page.ev(`(() => { document.querySelector('#panel-dids input[type=text]').value = 'DE00-DE04 F188 F111';
          [...document.querySelectorAll('#panel-dids button')].find(b => b.textContent === 'Read').click(); })()`);
        await page.waitFor('document.querySelectorAll("#panel-dids tbody tr").length === 7');
        await idle(page);
        shots.push(await page.shot(`04-dids-${tag}`));

        await page.ev(`(() => {
          document.querySelector('#panel-dids input.hex[placeholder=DID]').value = 'DE01';
          [...document.querySelectorAll('#panel-dids input')].find(i => i.placeholder === 'new bytes, hex').value = '0014';
          [...document.querySelectorAll('#panel-dids button')].find(b => b.textContent.startsWith('Write one DID')).click();
        })()`);
        await page.waitFor('document.getElementById("dlg").open', { what: 'the write dialog' });
        shots.push(await page.shot(`05-write-dialog-${tag}`));
        await page.click('#dlg-cancel');

        await page.click('#tab-dtc');
        await page.ev(`[...document.querySelectorAll('#panel-dtc button')]
          .find(b => b.textContent.startsWith('Clear ALL')).click()`);
        await page.waitFor('document.getElementById("dlg").open', { what: 'the clear-all dialog' });
        shots.push(await page.shot(`06-clear-all-dialog-${tag}`));
        await page.click('#dlg-cancel');

        await page.ev('for (let i = 0; i < 400; i++) app.log.addTrace(`12:00:0${i % 10} -> 22F188   (22 F188)`)');
        await page.click('#logview-trace');
        shots.push(await page.shot(`07-log-${tag}`));

        // Configuration: a loaded definition with a read value and one edit.
        await page.click('#logview-log');
        await cfgDefinition(page);
        await page.ev(`(() => { const f = document.getElementById('cfgfilter');
          f.value = 'Wireless charging'; f.dispatchEvent(new Event('input')); })()`);
        await cfgRead(page);
        await page.ev(`(() => { const r = [...document.querySelectorAll('#panel-config .cfgrow')]
          .find(x => !x.hidden); r.querySelector('.cfghead').click(); })()`);
        await page.waitFor('document.querySelector("#panel-config .cfgfield") !== null');
        shots.push(await page.shot(`08-config-${tag}`));

        await page.ev(`(() => { const s = document.querySelector('#panel-config .cfgfield select');
          s.value = '3'; s.dispatchEvent(new Event('change')); })()`);
        await page.waitFor('document.querySelector("#panel-config .cfgrow.changed") !== null');
        await page.ev(`[...document.querySelectorAll('#panel-config button')]
          .find(b => b.textContent.startsWith('Write changed')).click()`);
        await waitDialog(page, 'Write configuration');
        shots.push(await page.shot(`09-config-write-dialog-${tag}`));
        await closeDialog(page);

        // Central config: read it, then both of its dialogs.
        await page.click('#tab-ccc');
        await page.ev(`[...document.querySelectorAll('#panel-ccc button')]
          .find(b => b.textContent.startsWith('Read CCC')).click()`);
        await waitDialog(page, 'Read the central configuration');
        shots.push(await page.shot(`10-ccc-read-dialog-${tag}`));
        await closeDialog(page, 'dlg-ok');
        await page.waitFor('document.querySelectorAll("#panel-ccc .cfgrow").length === 4',
          { what: 'the decoded CCC blocks' }).catch(async e => {
          throw new Error(`${e.message}\n  result=${await page.text('#result')}`
            + `\n  info=${await page.text('#cccinfo')}`
            + `\n  defnote=${await page.text('#cccdefnote')}`
            + `\n  def=${await page.ev('document.getElementById("cccdef")?.value ?? "(no select)"')}`
            + `\n  opts=${await page.ev('document.getElementById("cccdef")?.options.length ?? -1')}`
            + `\n  busy=${await page.ev('app.state.busy')}`
            + `\n  log=${await page.ev('app.log.human.lines.slice(-8).join(" | ")')}`);
        });
        await idle(page);
        await page.ev(`(() => { const r = [...document.querySelectorAll('#panel-ccc .cfgrow')]
          .find(x => x.querySelector('.did').textContent === 'B2');
          r.querySelector('.cfghead').click(); })()`);
        shots.push(await page.shot(`11-ccc-${tag}`));

        await editCccField(page, '3');
        await page.ev(`[...document.querySelectorAll('#panel-ccc button')]
          .find(b => b.textContent.startsWith('Write CCC')).click()`);
        await waitDialog(page, 'Write central configuration');
        shots.push(await page.shot(`12-ccc-write-dialog-${tag}`));
        await closeDialog(page);

        await page.ev(`[...document.querySelectorAll('#panel-ccc button')]
          .find(b => b.textContent === 'Backups…').click()`);
        await waitDialog(page, 'Backups stored in this browser');
        shots.push(await page.shot(`13-backups-${tag}`));
        await closeDialog(page, 'dlg-ok');

        page.check();
      } finally {
        await page.close();
      }
    }
  }
  assert.ok(shots.length >= 52, `only ${shots.length} screenshots`);
  console.log(`screenshots in ${SHOTS}:\n  ${shots.map(s => path.basename(s)).join('\n  ')}`);
}, { timeout: 600_000 });
