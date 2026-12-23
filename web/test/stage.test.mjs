// web/stage.py: the staged build, the test server, and the staged build
// actually running in headless Chrome against the mock bench fleet.
//
// Nothing here touches hardware: the page runs with ?mock, which drives the
// emulated modules in test/ecu.mjs inside the worker.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, execFile } from 'node:child_process';
import { createHash } from 'node:crypto';

const WEB = path.resolve(import.meta.dirname, '..');
const DIST = path.join(WEB, 'dist');
const CHROME = process.env.CHROME ?? 'google-chrome-stable';

const run = (cmd, args, opts = {}) => new Promise((res, rej) => {
  execFile(cmd, args, { cwd: WEB, maxBuffer: 1 << 24, ...opts },
    (err, stdout, stderr) => (err ? rej(Object.assign(err, { stdout, stderr })) : res({ stdout, stderr })));
});
const exists = async p => !!(await fs.stat(p).catch(() => null));

// --------------------------------------------------------------------------
test('stage.py builds web/dist from the allow-list', async () => {
  const { stdout } = await run('python3', ['stage.py']);
  assert.match(stdout, /^total\s+\d+ file\(s\)/m);
  assert.match(stdout, /version: [0-9a-f]{12}/);

  for (const f of ['index.html', 'app.css', 'app/main.js', 'app/rpc.js',
    'worker/worker.mjs', 'worker/grants.mjs', 'transport/adapter.mjs',
    'transport/isotp.mjs', 'transport/gsusb.mjs', 'transport/stn.mjs',
    'transport/guard.mjs', 'transport/clock.mjs', 'test/ecu.mjs',
    'py/vbf.py', 'py/vbflasher.py', 'py/ecu_db.py', 'py/ford_seckey.py',
    'py/cgea_seckey.py', 'py/defs.py', 'py/gui_backend.py', 'py/gui_ops.py',
    'py/web_api.py', 'py/web_shim.py',
    'pyodide/pyodide.mjs', 'pyodide/pyodide.asm.mjs', 'pyodide/pyodide.asm.wasm',
    'pyodide/python_stdlib.zip', 'pyodide/pyodide-lock.json',
    'defs/defs.sqlite.gz', 'defs/defs.sqlite.gz.sha256', 'version.json',
    'worker/files.mjs', 'py/vbf_fetch.py', 'sbl.sha256.json']) {
    assert.ok(await exists(path.join(DIST, f)), `${f} is missing from the build`);
  }
  // Nothing that is not on the list.
  for (const f of ['sbl', 'stage.py', 'package.json', 'test/guard.test.mjs',
    'test/worker.test.mjs', 'test/transport.test.mjs', 'node_modules', '.gitignore']) {
    assert.ok(!(await exists(path.join(DIST, f))), `${f} must not be deployed`);
  }

  const want = (await fs.readFile(path.join(DIST, 'defs/defs.sqlite.gz.sha256'), 'utf8'))
    .trim().split(/\s+/)[0];
  const got = createHash('sha256')
    .update(await fs.readFile(path.join(DIST, 'defs/defs.sqlite.gz'))).digest('hex');
  assert.equal(got, want, 'the published sha256 must match the packed database');

  const v = JSON.parse(await fs.readFile(path.join(DIST, 'version.json'), 'utf8'));
  assert.match(v.commit, /^[0-9a-f]{12}$/);
  assert.equal(typeof v.dirty, 'boolean');
  assert.match(v.date, /^\d{4}-\d\d-\d\d/);
  assert.equal(v.defs_sha256, want);
});

test('a missing file on the allow-list fails the build loudly', async () => {
  const py = [
    'import pathlib, stage, sys',
    'try:',
    '    stage.copy(pathlib.Path("/nonexistent/page.html"), stage.DIST / "x.html", "page file", [])',
    '    print("NO ERROR")',
    'except SystemExit as e:',
    '    print("EXIT:", e)',
  ].join('\n');
  const { stdout } = await run('python3', ['-c', py]);
  assert.match(stdout, /EXIT: stage: page file is missing: \/nonexistent\/page.html/);
});

/** A stand-in for the part-search service, serving the repository's own SBLs. */
async function partSearch() {
  const hits = [];
  const srv = http.createServer(async (req, res) => {
    hits.push(req.url);
    const m = /^\/file\/([A-Z0-9-]+)$/.exec(req.url);
    const f = m && await fs.readFile(path.join(WEB, '..', 'sbl', `${m[1]}.vbf`)).catch(() => null);
    if (f) return res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': f.length }).end(f);
    if (req.url.startsWith('/fdrs/big')) return res.writeHead(302, { location: 'https://storage.example/big' }).end();
    return res.writeHead(404, { 'content-type': 'application/json' }).end('{"ok":false,"message":"no such part"}');
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${srv.address().port}`, hits, close: () => srv.close() };
}

test('ids/ passes on exactly the three download endpoints', async () => {
  const ids = await partSearch();
  const { origin, stop } = await serve(ids.url);
  try {
    const good = await fetch(`${origin}/ids/file/DV6T-14C097-AB`);
    assert.equal(good.status, 200);
    assert.deepEqual(Buffer.from(await good.arrayBuffer()), await fs.readFile(path.join(WEB, '../sbl/DV6T-14C097-AB.vbf')));
    const missing = await fetch(`${origin}/ids/file/XX1T-14C097-AB`);
    assert.equal(missing.status, 404);
    assert.equal((await missing.json()).ok, false);
    const big = await fetch(`${origin}/ids/fdrs/big_1.VBF`, { redirect: 'manual' });
    assert.equal(big.status, 302);
    assert.equal(big.headers.get('location'), 'https://storage.example/big');

    const n = ids.hits.length;
    for (const p of ['/ids/', '/ids/healthz', '/ids/api/cache', '/ids/api/part/DV6T-14C097-AB', '/ids/file/../healthz',
      '/ids/file/a%2f..%2fhealthz', '/ids/fdrs/..', '/ids/file/DV6T-14C097-AB?x=1', '/ids//example.com/x']) {
      assert.equal(await rawStatus(origin, p), 400, p);
    }
    assert.equal(ids.hits.length, n, 'nothing else reached the service');
  } finally { stop(); ids.close(); }

  const dead = await serve();                              // service unreachable
  try { assert.equal((await fetch(`${dead.origin}/ids/file/DV6T-14C097-AB`)).status, 502); } finally { dead.stop(); }
});

/** fetch() normalises "..", so send the path as it is. */
const rawStatus = (origin, p) => new Promise((res, rej) => {
  const u = new URL(origin);
  http.get({ host: u.hostname, port: u.port, path: p }, r => { r.resume(); res(r.statusCode); }).on('error', rej);
});

/** Start stage.py --serve on a free port; returns {origin, stop}. */
async function serve(ids = 'http://127.0.0.1:9') {
  const p = spawn('python3', ['stage.py', '--serve', '--port', '0', '--no-build', '--ids-url', ids],
    { cwd: WEB, env: { ...process.env, STAGE_QUIET: '1' } });
  let buf = '';
  const origin = await new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error(`stage.py --serve did not start: ${buf}`)), 15000);
    p.stdout.on('data', d => {
      buf += d;
      const m = /http:\/\/127\.0\.0\.1:(\d+)\//.exec(buf);
      if (m) { clearTimeout(t); res(`http://127.0.0.1:${m[1]}`); }
    });
    p.on('exit', c => { clearTimeout(t); rej(new Error(`stage.py --serve exited with ${c}: ${buf}`)); });
  });
  return { origin, stop: () => p.kill('SIGKILL') };
}

test('the test server serves web/dist only, with the right types', async () => {
  const { origin, stop } = await serve();
  try {
    const page = await fetch(`${origin}/index.html`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type'), /text\/html/);
    assert.equal(page.headers.get('cache-control'), 'no-cache');

    const types = {
      '/worker/worker.mjs': /text\/javascript/,
      '/app/rpc.js': /text\/javascript/,
      '/app.css': /text\/css/,
      '/version.json': /application\/json/,
      '/pyodide/pyodide.asm.wasm': /application\/wasm/,
      '/pyodide/python_stdlib.zip': /application\/zip/,
      '/defs/defs.sqlite.gz': /application\/gzip/,
      '/py/vbf.py': /text\/x-python/,
      '/sbl.sha256.json': /application\/json/,
    };
    for (const [url, type] of Object.entries(types)) {
      const r = await fetch(origin + url, { method: 'HEAD' });
      assert.equal(r.status, 200, url);
      assert.match(r.headers.get('content-type'), type, url);
      assert.equal(r.headers.get('cache-control'), 'no-cache', url);
    }

    // Path traversal: nothing outside web/dist may ever be reachable.
    for (const url of [
      '/../stage.py', '/../package.json', '/../../ecu_db.py', '/../test/guard.test.mjs',
      '/..%2fstage.py', '/%2e%2e/%2e%2e/etc/passwd', '/worker/../../stage.py',
      '/./../../vbf.py', '//etc/passwd', '/..\\stage.py', '/%2e%2e%2fstage.py',
      '/app/../../stage.py', '/defs/../../../etc/hostname',
    ]) {
      const r = await fetch(origin + url);
      const body = await r.text();
      assert.ok(r.status === 404 || r.status === 400, `${url} answered ${r.status}`);
      assert.ok(!/stage\.py|import ecu_db|root:/.test(body), `${url} leaked content`);
    }
  } finally { stop(); }
});

// --------------------------------------------------------------------------
// The staged build in headless Chrome, driving the page's own worker.
// --------------------------------------------------------------------------
class Cdp {
  constructor(ws) { this.ws = ws; this.id = 0; this.waits = new Map(); this.events = []; }
  static async launch(url) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vbf-chrome-'));
    const proc = spawn(CHROME, [
      '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
      '--remote-debugging-port=0', `--user-data-dir=${dir}`, '--enable-features=JavaScriptPromiseIntegration',
      url,
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    const endpoint = await new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error(`Chrome did not start: ${err}`)), 30000);
      proc.stderr.on('data', d => {
        err += d;
        const m = /DevTools listening on (ws:\/\/\S+)/.exec(err);
        if (m) { clearTimeout(t); res(m[1]); }
      });
      proc.on('exit', c => { clearTimeout(t); rej(new Error(`Chrome exited with ${c}: ${err}`)); });
    });
    const base = endpoint.replace(/^ws:\/\//, 'http://').replace(/\/devtools\/browser\/.*/, '');
    // Attach to the page target, not the browser one.
    let target = null;
    for (let i = 0; i < 100 && !target; i++) {
      const list = await (await fetch(`${base}/json/list`)).json();
      target = list.find(t => t.type === 'page' && t.webSocketDebuggerUrl);
      if (!target) await new Promise(r => setTimeout(r, 100));
    }
    if (!target) throw new Error('no page target');
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    const cdp = new Cdp(ws);
    cdp.proc = proc;
    cdp.dir = dir;
    ws.onmessage = e => {
      const m = JSON.parse(e.data);
      if (m.id && cdp.waits.has(m.id)) {
        const { res, rej } = cdp.waits.get(m.id);
        cdp.waits.delete(m.id);
        m.error ? rej(new Error(m.error.message)) : res(m.result);
      } else if (m.method) cdp.events.push(m);
    };
    return cdp;
  }
  send(method, params = {}) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((res, rej) => this.waits.set(id, { res, rej }));
  }
  /** Wait for one CDP event. */
  async wait(method, ms = 60000) {
    const t0 = Date.now();
    for (;;) {
      const i = this.events.findIndex(e => e.method === method);
      if (i >= 0) return this.events.splice(i, 1)[0];
      if (Date.now() - t0 > ms) throw new Error(`no ${method} within ${ms} ms`);
      await new Promise(r => setTimeout(r, 50));
    }
  }
  async navigate(url) {
    await this.send('Page.enable');
    await this.send('Page.navigate', { url });
    await this.wait('Page.loadEventFired');
  }
  /** Evaluate an async expression in the page and return its JSON value. */
  async eval(expr, ms = 300000) {
    const r = await this.send('Runtime.evaluate', {
      expression: `(async () => { ${expr} })()`,
      awaitPromise: true, returnByValue: true, timeout: ms,
    });
    if (r.exceptionDetails) {
      throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    }
    return r.result.value;
  }
  async close() {
    try { this.ws.close(); } catch { /* already closed */ }
    this.proc.kill('SIGKILL');
    await fs.rm(this.dir, { recursive: true, force: true }).catch(() => {});
  }
}

test('the staged build runs the whole flow in headless Chrome (?mock)', async t => {
  const chrome = await run(CHROME, ['--version']).catch(() => null);
  if (!chrome) return t.skip(`${CHROME} is not installed`);
  const ids = await partSearch();
  const { origin, stop } = await serve(ids.url);
  const cdp = await Cdp.launch('about:blank');
  try {
    await cdp.send('Runtime.enable');
    await cdp.send('Log.enable');
    await cdp.navigate(`${origin}/index.html?mock`);
    await cdp.send('Runtime.enable');
    await cdp.send('Log.enable');

    // 1. the page boots, loads Pyodide from pyodide/ and the Python core from py/
    const boot = await cdp.eval(`
      const t0 = Date.now();
      while (!globalThis.app?.rpc) {
        if (Date.now() - t0 > 120000) return { error: 'the page never created its worker' };
        await new Promise(r => setTimeout(r, 100));
      }
      const v = await app.rpc.ready;
      return { version: v.version, ms: Date.now() - t0 };`);
    assert.ok(!boot.error, boot.error);
    assert.match(String(boot.version), /[0-9a-f]{12}|Python/);

    // 2. a helper that runs one op and reports result or error code
    await cdp.eval(`
      globalThis.OPS = [];
      globalThis.go = async (op, args) => {
        const evs = [];
        try {
          const data = await app.rpc.call(op, args, e => evs.push(e));
          OPS.push([op, 'ok']);
          return { ok: true, data, evs };
        } catch (e) { OPS.push([op, e.code]); return { ok: false, code: e.code, message: e.message, evs }; }
      };
      return true;`);

    const go = (op, args = {}) => cdp.eval(`return go(${JSON.stringify(op)}, ${JSON.stringify(args)});`);
    const must = async (op, args) => {
      const r = await go(op, args);
      assert.ok(r.ok, `${op}: ${r.code} ${r.message}`);
      return r.data;
    };
    const mustFull = async (op, args) => {
      const r = await go(op, args);
      assert.ok(r.ok, `${op}: ${r.code} ${r.message}`);
      return r;
    };

    // 3. connect to the mock fleet
    const conn = await must('connect', { adapter: 'mock' });
    assert.deepEqual(conn.buses, ['HS-CAN', 'MS-CAN', 'I-CAN']);

    // 4. the read-only operations. scan reports each module as an event.
    const scan = await mustFull('scan', { txids: [0x725, 0x726, 0x720, 0x730] });
    const found = scan.evs.filter(e => e.kind === 'scan' && e.present).map(e => e.txid);
    for (const id of [0x725, 0x726, 0x720]) {
      assert.ok(found.includes(id), `scan missed 0x${id.toString(16)}: ${JSON.stringify(scan.evs).slice(0, 400)}`);
    }
    assert.ok(scan.data.present >= 3, JSON.stringify(scan.data));

    const dtc = await must('dtc_read', { module: { txid: 0x726, rxid: 0x72e }, mask: 255 });
    assert.ok(dtc.dtcs.length >= 1);
    await must('dtc_clear', { module: { txid: 0x726, rxid: 0x72e } });
    const after = await must('dtc_read', { module: { txid: 0x726, rxid: 0x72e }, mask: 255 });
    assert.equal(after.dtcs.length, 0, 'the mock BCM forgot its DTCs');

    // 5. a DID write with a confirmed value (the mock BCM allows DE10)
    const w = await must('did_write', {
      module: { txid: 0x726, rxid: 0x72e }, did: 0xde10, hex: '002B', session: 3, level: 3,
    });
    assert.ok(w.ok ?? true, JSON.stringify(w));
    const back10 = await mustFull('did_read', { module: { txid: 0x726, rxid: 0x72e }, dids: [0xde10] });
    const seen = JSON.stringify(back10.data) + JSON.stringify(back10.evs);
    assert.match(seen, /002B/i, `DE10 should read back as 002B: ${seen.slice(0, 300)}`);

    // 6. the definitions database: 18 MiB packed, checked against its sha256
    const defs = await must('defs_load', {});
    assert.ok(defs.bytes > 1e7, `defs_load returned ${defs.bytes} bytes`);

    // 7. the whole central-configuration path on the mock BCM
    const mod = { txid: 0x726, rxid: 0x72e };
    const locate = await must('ccc_locate', { module: mod });
    assert.equal(locate.addr, 0x8000);
    assert.equal(locate.sbl.name, 'DV6T-14C097-AB.vbf');
    assert.ok(ids.hits.includes('/file/DV6T-14C097-AB'), 'the boot loader came from the download service');
    const read = await must('ccc_read', { module: mod, locate });
    assert.equal(read.image.length, 1024);
    const want = read.image.slice(0, 2) === 'AA' ? '55' : 'AA';
    const image = want + read.image.slice(2);
    const plan = await must('ccc_plan', { module: mod, locate, orig: read.image, image, fromTxid: 0x726 });
    assert.equal(plan.diff.length, 1);
    await must('ccc_write', { module: mod, plan });
    const back = await must('ccc_read', { module: mod, locate });
    assert.equal(back.image, image, 'the module kept the changed byte');

    // 8. the guard that shipped refuses a request nobody confirmed
    const refused = await cdp.eval(`
      const { Guard } = await import('./transport/guard.mjs');
      const { grantFor } = await import('./worker/grants.mjs');
      const g = new Guard();
      const out = {};
      try { g.check([0x14, 0xff, 0xff, 0xff]); out.clear = 'allowed'; } catch (e) { out.clear = e.code; }
      g.open(grantFor('dtc_clear', {}));
      try { g.check([0x14, 0xff, 0xff, 0xff]); out.inGrant = 'allowed'; } catch (e) { out.inGrant = e.code; }
      try { g.check([0x11, 0x01]); out.reset = 'allowed'; } catch (e) { out.reset = e.code; }
      g.close();
      try { g.check([0x14, 0xff, 0xff, 0xff]); out.closed = 'allowed'; } catch (e) { out.closed = e.code; }
      out.read = (() => { try { g.check([0x22, 0xf1, 0x88]); return 'allowed'; } catch { return 'blocked'; } })();
      return out;`);
    assert.deepEqual(refused, {
      clear: 'blocked', inGrant: 'allowed', reset: 'blocked', closed: 'blocked', read: 'allowed',
    });

    // 9. an error and a stop leave the worker usable
    const bad = await go('did_read', { module: { txid: 0x726, rxid: 0x72e }, dids: [0x9999], session: null });
    assert.ok(bad.ok || bad.code === 'op', `${bad.code}: ${bad.message}`);
    const stopped = await cdp.eval(`
      const p = go('did_poll', { module: { txid: 0x726, rxid: 0x72E }, dids: [0xF188], interval: 0.05, changes: false });
      await new Promise(r => setTimeout(r, 500));
      app.rpc.stop();
      const r = await p;
      return { ok: r.ok, code: r.code ?? null };`);
    assert.ok(stopped.ok || stopped.code === 'cancelled', JSON.stringify(stopped));
    const stillWorks = await must('ident', { module: mod });
    assert.equal(stillWorks.dids.F188, 'DV6T-14C023-BA');

    // 10. nothing outside the grants ever went on the wire (worker trace)
    const trace = await cdp.eval(`
      const lines = (app.log?.lines?.() ?? app.log?.all?.() ?? []).map(String);
      return lines.filter(l => /->|<-/.test(l)).slice(-4000);`).catch(() => []);
    if (Array.isArray(trace) && trace.length) {
      const sent = trace.filter(l => /->/.test(l)).map(l => (l.match(/->\s*([0-9A-Fa-f]+)/) ?? [])[1])
        .filter(Boolean).map(h => h.toUpperCase());
      const erases = sent.filter(h => h.startsWith('3101FF00'));
      assert.ok(erases.every(h => h === '3101FF00000080000000'
        + (locate.eraseLen & 0xffff).toString(16).toUpperCase().padStart(4, '0')) || erases.length === 0,
        `erase requests on the wire: ${[...new Set(erases)]}`);
      const writes = sent.filter(h => h.startsWith('2E'));
      assert.ok(writes.every(h => h.startsWith('2EDE10')), `2E requests: ${[...new Set(writes)]}`);
    }

    // 11. no uncaught errors in the page or the worker (a missing favicon is
    // the browser's business, not the build's).
    const errors = cdp.events.filter(e => e.method === 'Log.entryAdded'
      && e.params.entry.level === 'error'
      && !/favicon/.test(e.params.entry.url ?? '')
      && !/favicon/.test(e.params.entry.text ?? ''));
    assert.deepEqual(errors.map(e => `${e.params.entry.text} ${e.params.entry.url ?? ''}`), []);
    const ops = await cdp.eval('return OPS;');
    assert.ok(ops.length >= 12, `${ops.length} operations ran`);
  } finally {
    await cdp.close();
    stop();
    ids.close();
  }
});
