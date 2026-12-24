// The module worker: Pyodide plus the Python core on one side, the adapter,
// the send guard and the page protocol on the other.
//
//   page -> worker   {id, op, args}          and {op:"stop"} without an id
//   worker -> page   ready | result | error | event | log | trace | adapter-lost
//
// Operations run one at a time in the order they arrive. `stop` bypasses the
// queue. connect, disconnect and defs_load are done here in JavaScript;
// everything else goes to web_api.call through runPythonAsync, which suspends
// the blocking Python on JSPI while JavaScript does the bus work.
//
// Testable from Node: createWorker({post, readFile, ...}) has no browser
// globals in it; the glue at the bottom wires it to a real worker scope.
import { connect } from '../transport/adapter.mjs';
import { Guard } from '../transport/guard.mjs';
import { grantFor, describe } from './grants.mjs';
import { setHidden } from '../transport/clock.mjs';
import { VbfFiles } from './files.mjs';

/**
 * Every Python module the core needs, mounted flat into /app.
 * Staged (web/dist) they live in py/; in the development tree the repo files
 * are two levels up and web_api/web_shim sit next to this file.
 */
const PY_FILES = ['vbf.py', 'vbflasher.py', 'ecu_db.py', 'ford_seckey.py',
  'cgea_seckey.py', 'defs.py', 'gui_backend.py', 'gui_ops.py',
  'vbf_fetch.py', 'web_api.py', 'web_shim.py'];
const PY_DIRS = ['../py/', '../../', './'];
const SBL_DIRS = ['../../sbl/'];           // development tree only; a build has none
const DEFS_GZ_DIRS = ['../defs/', '../../defs/'];
const DEFS_PATH = '/app/defs/vbflasher_defs.sqlite';
const FLUSH_MS = 50;                       // at most 20 posts/s of log and trace

const rel = p => new URL(p, import.meta.url);
const CODES = new Set(['op', 'blocked', 'adapter', 'cancelled', 'internal']);
const coded = (code, message) => Object.assign(new Error(message), { code });

/** Pyodide lives in pyodide/ when staged and in node_modules/ in the dev tree. */
async function loadRuntime(env) {
  if (env.loadPyodide) return { loadPyodide: env.loadPyodide, indexURL: env.indexURL };
  let last;
  for (const p of ['../pyodide/pyodide.mjs', '../node_modules/pyodide/pyodide.mjs']) {
    try {
      const url = rel(p);
      const mod = await import(/* @vite-ignore */ url.href);
      return { loadPyodide: mod.loadPyodide, indexURL: new URL('./', url).href };
    } catch (e) { last = e; }
  }
  throw new Error(`Pyodide is missing next to the worker (${last?.message ?? 'no reason'})`);
}

/**
 * Collects log, trace and event messages and posts them in batches.
 * Log lines and trace lines of one batch travel as a single message each, so a
 * flood of them costs two posts per tick instead of hundreds. Nothing is
 * dropped and the order inside each kind is kept.
 */
class Outbox {
  constructor(post, { envelope = false, flushMs = FLUSH_MS } = {}) {
    Object.assign(this, { post, envelope, flushMs });
    this.logs = [];
    this.traces = [];
    this.events = [];
    this.timer = null;
    this.posts = 0;
  }
  now(m) { this.posts++; this.post(m); }          // results and errors never wait
  log(text, level = 'info') { this.logs.push({ text: String(text), level }); this.arm(); }
  trace(line) { this.traces.push(String(line)); this.arm(); }
  event(id, data) { this.events.push({ type: 'event', id, data }); this.arm(); }
  arm() {
    if (this.timer === null) {
      this.timer = setTimeout(() => this.flush(), this.flushMs);
      this.timer?.unref?.();
    }
  }
  flush() {
    if (this.timer !== null) { clearTimeout(this.timer); this.timer = null; }
    const items = [];
    for (const level of ['info', 'warn', 'error']) {
      const text = this.logs.filter(l => l.level === level).map(l => l.text).join('\n');
      if (text) items.push({ type: 'log', text, level });
    }
    this.logs.length = 0;
    if (this.traces.length) items.push({ type: 'trace', line: this.traces.join('\n') });
    this.traces.length = 0;
    items.push(...this.events.splice(0));
    if (!items.length) return;
    if (this.envelope && items.length > 1) this.now({ type: 'batch', items });
    else for (const m of items) this.now(m);
  }
}

const sha256hex = async bytes => [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))]
  .map(b => b.toString(16).padStart(2, '0')).join('');

/**
 * The packed definitions database, checked against the sha256 the build
 * published. Cache Storage matches URLs without their fragment, so the hash
 * goes in the query: under `#sha` every build shared one entry and the
 * previous build's file came back for the new hash. A cached copy that does
 * not match is dropped and fetched again, and keeping a new build drops the
 * older ones.
 * @param {{want:string, store:Cache|null, fetchGz:()=>Promise<Uint8Array>,
 *          sha256:((b:Uint8Array)=>Promise<string>)|null}} o
 */
export async function packedDefs({ want, store, fetchGz, sha256 }) {
  const key = `defs.sqlite.gz?sha256=${want}`;
  const hit = await store?.match(key);
  if (hit) {
    const gz = new Uint8Array(await hit.arrayBuffer());
    if (!sha256 || !want || await sha256(gz) === want) return { gz, cached: true };
    await store.delete(key);
  }
  const gz = await fetchGz();
  const got = sha256 ? await sha256(gz) : '';
  if (want && got && got !== want) {
    throw new Error(`defs.sqlite.gz does not match its sha256 (${got.slice(0, 12)}... `
      + `instead of ${want.slice(0, 12)}...); the build on this server is broken`);
  }
  if (store) {
    for (const old of await store.keys()) await store.delete(old);
    await store.put(key, new Response(gz));
  }
  return { gz, cached: false };
}

/** One line for the user, never a stack trace. */
function errorText(e) {
  const raw = String(e?.message ?? e ?? 'failed');
  const lines = raw.split('\n').map(s => s.trim()).filter(Boolean);
  const last = lines[lines.length - 1] ?? 'failed';
  return last.replace(/^[A-Za-z_][\w.]*(Error|Exit|Cancelled)?:\s*/, '');
}

export function createWorker(env = {}) {
  const post = env.post ?? (m => globalThis.postMessage(m));
  const out = new Outbox(post, { envelope: !!env.envelope, flushMs: env.flushMs });
  const readFile = env.readFile ?? (async p => {
    const r = await fetch(rel(p), { cache: 'no-store' });
    if (!r.ok) throw new Error(`${p}: HTTP ${r.status}`);
    return new Uint8Array(await r.arrayBuffer());
  });
  /** First of several candidate paths that exists. */
  const readAny = async (dirs, name) => {
    let last;
    for (const d of dirs) {
      try { return await readFile(d + name); } catch (e) { last = e; }
    }
    throw new Error(`${name} is not on this server (${last?.message ?? 'no reason'})`);
  };
  const files = new VbfFiles({
    fetch: env.fetch ?? ((...a) => fetch(...a)), url: p => rel(p).href,
    caches: typeof caches === 'object' ? caches : null,
  });
  const guard = new Guard({ note: t => out.log(t, 'warn') });

  let py = null;
  let adapter = null;
  let current = null;               // {id, op} of the running operation
  let critical = false;             // between erase and the end of a CCC write
  let cancelled = false;            // JavaScript-side stop flag
  const sbls = new Set();           // SBL files already mounted
  let chain = null;                 // the job queue

  const hostIsotp = async (bus, tx, rx) => guard.wrap(await adapter.isotp(bus, tx, rx));
  const hostBroadcast = async (bus, id, bytes) => {
    const b = Uint8Array.from(bytes);
    guard.checkBroadcast(id, b);
    return adapter.broadcast(bus, id, b);
  };
  const host = {
    isotp: hostIsotp, broadcast: hostBroadcast,
    max_request: () => adapter?.maxRequest ?? null,
    // The contract names these host_*; keep both so either spelling works.
    host_isotp: hostIsotp, host_broadcast: hostBroadcast,
    host_max_request: () => adapter?.maxRequest ?? null,
  };

  // -- Python ------------------------------------------------------------
  async function boot() {
    const { loadPyodide, indexURL } = await loadRuntime(env);
    py = await loadPyodide({
      indexURL,
      stdout: t => out.log(t, 'info'),
      stderr: t => out.log(t, 'warn'),
    });
    py.FS.mkdirTree('/app/defs');
    py.FS.mkdirTree('/app/sbl');
    for (const f of PY_FILES) py.FS.writeFile(`/app/${f}`, await readAny(PY_DIRS, f));
    await py.runPythonAsync(
      "import sys\n"
      + "sys.path.insert(0, '/app')\n"
      + "import vbf, vbflasher as vf, gui_backend as B, gui_ops as G\n"
      + "import ecu_db, defs as D, web_shim, web_api\n"
      // SystemExit would also end Pyodide's event loop task as an uncaught error.
      + "def _call(op, args):\n"
      + "    try:\n"
      + "        return web_api.call(op, args)\n"
      + "    except SystemExit as e:\n"
      + "        raise B.OpError(str(e)) from None\n"
      + "def _sbl_names(txid):\n"
      + "    p = ecu_db.get_profile(txid)\n"
      + "    if p is None:\n"
      + "        return []\n"
      + "    names = [r.filename for r in p.sbls]\n"
      + "    if p.default_sbl:\n"
      + "        names.append(p.default_sbl)\n"
      + "    return [n for n in names if n]\n");
    py.globals.set('js_emit', s => {
      try { out.event(current?.id ?? null, JSON.parse(s)); }
      catch { out.log(`unreadable event from the core: ${s}`, 'warn'); }
    });
    await py.runPythonAsync('web_api.set_host(js_emit)');
    let version = `Python ${py.runPython('sys.version.split()[0]')}`;
    try {
      const v = JSON.parse(new TextDecoder().decode(await readFile('../version.json')));
      version = [v.commit, v.dirty ? 'dirty' : null, v.date].filter(Boolean).join(' ');
    } catch { /* unstaged dev tree: no version.json */ }
    return version;
  }

  function installShim() {
    py.globals.set('js_host', host);
    py.globals.set('js_trace', line => out.trace(line));
    const cap = py.runPython('web_shim.install(vbf, vf, B, js_host, True, js_trace)');
    out.log(cap ? `adapter caps one request at ${cap} B` : 'no request cap from this adapter');
  }

  async function runPython(op, args) {
    py.globals.set('_op', op);
    py.globals.set('_args', JSON.stringify(args ?? {}));
    const json = await py.runPythonAsync('_call(_op, _args)');
    return JSON.parse(json);
  }

  /** The contract's error codes. */
  function codeFor(e, blockedBefore) {
    const type = e?.type ?? '';
    const text = String(e?.message ?? e ?? '');
    if (CODES.has(e?.code)) return e.code;             // thrown with its code already
    if (type === 'Cancelled' || /\bCancelled\b/.test(text)) return 'cancelled';
    if (guard.blocked > blockedBefore || /send guard refused/.test(text)) return 'blocked';
    if (/^grant:/.test(text)) return 'op';
    if (/ECOMM|adapter (is )?(gone|lost)|the adapter/i.test(text)) return 'adapter';
    if (type === 'OpError' || type === 'SystemExit' || /OpError|SystemExit/.test(text)) return 'op';
    return 'internal';
  }

  // -- operations done in JavaScript -------------------------------------
  const jsOps = {
    async connect(args) {
      if (adapter) await jsOps.disconnect();
      adapter = await connect(args ?? {}, { note: t => out.log(t), fleet: env.fleet ?? null });
      adapter.onLost = message => {
        out.flush();
        out.now({ type: 'adapter-lost', message });
      };
      installShim();
      return {
        name: adapter.name, detail: adapter.detail,
        buses: adapter.buses, maxRequest: adapter.maxRequest,
      };
    },

    async vbf_get(args, id) {
      const f = await getVbf(args?.pn, {
        cancelled: () => cancelled,
        progress: (done, total) => out.event(id, { kind: 'download', done, total }),
      });
      if (!f.large) out.log(`${f.pn}: ${f.bytes.length} bytes from ${f.source}, part number and CRCs match`);
      return f;
    },

    /** Rewire without reconnecting: the next conversation routes to the new bus. */
    async wiring(args) {
      if (!adapter) throw coded('adapter', 'connect an adapter first');
      const b = args?.busOverride || null;
      if (b && !adapter.buses.includes(b)) {
        throw coded('op', `${adapter.name} cannot reach ${b}. Connected buses: ${adapter.buses.join(', ')}.`);
      }
      adapter.busOverride = b;
      return { busOverride: b };
    },

    async disconnect() {
      const a = adapter;
      adapter = null;
      if (a) { a.onLost = null; try { await a.close(); } catch { /* already gone */ } }
      return {};
    },

    /**
     * Load the definitions database once: take the packed file from Cache
     * Storage when it is already there, check it against the sha256 the build
     * published, unpack it into the Pyodide file system and open it.
     */
    async defs_load(args, id) {
      if (py.FS.analyzePath(DEFS_PATH).exists) {
        const meta = await runPython('defs_open', { path: DEFS_PATH });
        return { bytes: py.FS.stat(DEFS_PATH).size, cached: true, ...meta };
      }
      const want = (new TextDecoder().decode(await readAny(DEFS_GZ_DIRS, 'defs.sqlite.gz.sha256')))
        .trim().split(/\s+/)[0].toLowerCase();
      const cs = env.caches !== undefined ? env.caches : (typeof caches === 'object' ? caches : null);
      const { gz, cached } = await packedDefs({
        want,
        store: cs ? await cs.open('vbflasher-defs') : null,
        fetchGz: () => readAny(DEFS_GZ_DIRS, 'defs.sqlite.gz'),
        sha256: globalThis.crypto?.subtle ? sha256hex : null,
      });
      // Unpack in slices so the page sees progress and `stop` still works.
      const total = gz.byteLength;
      let done = 0;
      const packed = new ReadableStream({
        async pull(c) {
          if (cancelled) { c.error(new Error('Cancelled')); return; }
          if (done >= total) { c.close(); return; }
          const end = Math.min(total, done + 262144);
          c.enqueue(gz.subarray(done, end));
          done = end;
          out.event(id, { kind: 'download', done, total });
        },
      });
      const plain = packed.pipeThrough(new DecompressionStream('gzip'));
      const buf = new Uint8Array(await new Response(plain).arrayBuffer());
      py.FS.writeFile(DEFS_PATH, buf);
      const meta = await runPython('defs_open', { path: DEFS_PATH });
      return { bytes: buf.byteLength, cached, ...meta };
    },
  };

  /**
   * A VBF by part number, checked: its header names that part and every CRC is
   * right. Only checked files are kept, and a kept one is checked again.
   */
  async function getVbf(pn, opts) {
    const f = await files.get(pn, opts);
    if (f.large) return f;
    const tmp = `/tmp/${f.pn}.vbf`;
    py.FS.writeFile(tmp, f.bytes);
    try {
      f.info = await runPython('vbf_info', { path: tmp, pn: f.pn });
    } catch (e) {
      await files.forget(f.pn);
      throw coded('op', errorText(e));
    } finally { py.FS.unlink(tmp); }
    if (f.source !== 'cache') await files.keep(f.pn, f.bytes);
    return f;
  }

  /** SHA-256 of the boot loaders known at build time: {part number: hex}. */
  let pins = null;
  async function getSbl(name) {
    const f = await getVbf(name);
    if (f.large) throw new Error(`${name} is far too large for a boot loader`);
    pins ??= JSON.parse(new TextDecoder().decode(await readFile('../sbl.sha256.json')));
    const got = [...new Uint8Array(await crypto.subtle.digest('SHA-256', f.bytes))]
      .map(b => b.toString(16).padStart(2, '0')).join('');
    if (pins[f.pn] && pins[f.pn] !== got) {
      await files.forget(f.pn);
      throw new Error(`${name} differs from the known boot loader; not used`);
    }
    return f;
  }

  /** CCC work needs the module's own SBL file in /app/sbl. */
  async function mountSbls(args) {
    const m = args?.module ?? args?.plan?.module ?? null;
    const txid = m?.txid;
    if (!Number.isInteger(txid)) return;
    py.globals.set('_txid', txid);
    const names = py.runPython('_sbl_names(_txid)').toJs();
    for (const n of names) {
      if (sbls.has(n)) continue;
      let from, bytes;
      try {
        if (env.readFile && !env.fetch) throw new Error('no download service here');   // Node tests
        ({ source: from, bytes } = await getSbl(n));
      } catch (e) {
        bytes = await readAny(SBL_DIRS, encodeURIComponent(n)).catch(() => null);
        from = 'the development tree';
        if (!bytes) { out.log(`boot loader ${n}: ${errorText(e)}`, 'warn'); continue; }
      }
      py.FS.writeFile(`/app/sbl/${n}`, bytes);
      sbls.add(n);
      out.log(`boot loader ${n} from ${from}`);
    }
  }

  // -- job queue ---------------------------------------------------------
  async function run(msg) {
    const { id, op, args } = msg;
    current = { id, op };
    critical = false;
    cancelled = false;
    const blockedBefore = guard.blocked;
    let grant = null;
    try {
      if (!py) throw new Error('the worker is still starting up');
      if (jsOps[op]) {
        const data = await jsOps[op](args, id);
        out.flush();
        out.now({ type: 'result', id, data });
        return;
      }
      if (!adapter && NEEDS_ADAPTER.test(op)) {
        throw coded('adapter', 'connect an adapter first');
      }
      grant = guard.open(grantFor(op, args ?? {}));
      if (grant) out.log(`${op}: opened ${describe(grant)}`);
      if (op.startsWith('ccc_')) await mountSbls(args);
      const data = await runPython(op, args);
      out.flush();
      out.now({ type: 'result', id, data });
    } catch (e) {
      const code = codeFor(e, blockedBefore);
      out.flush();
      out.now({ type: 'error', id, message: errorText(e), code });
    } finally {
      guard.close();
      current = null;
      critical = false;
    }
  }

  const NEEDS_ADAPTER = /^(ident|scan|dtc_|did_|reset|cfg_read|cfg_write|ccc_locate|ccc_read|ccc_write)/;

  function stop() {
    if (!current) return;
    if (critical) {
      out.log('Stop is disabled between erase and the end of a CCC write.', 'warn');
      return;
    }
    cancelled = true;
    try { py?.runPython('web_api.cancel()'); }
    catch (e) { out.log(`stop: ${errorText(e)}`, 'warn'); }
  }

  // A CCC write becomes uninterruptible as soon as the module is erased.
  const watchProgress = data => {
    if (current?.op === 'ccc_write' && data?.kind === 'progress' && data.stage === 'erase') critical = true;
  };
  const origEvent = out.event.bind(out);
  out.event = (id, data) => { watchProgress(data); origEvent(id, data); };

  const ready = boot().then(
    version => { out.now({ type: 'ready', version }); return version; },
    e => {
      out.log(`the worker could not start: ${errorText(e)}`, 'error');
      out.flush();
      out.now({ type: 'error', id: null, message: errorText(e), code: 'internal' });
      throw e;
    });
  ready.catch(() => {});
  chain = ready.catch(() => {});

  function handle(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.op === 'stop') { stop(); return; }         // never queued
    // Nor is this: it matters most while a long operation is running.
    if (msg.op === 'hidden') { setHidden(!!msg.args?.hidden); return; }
    chain = chain.then(() => run(msg)).catch(e => {
      out.now({ type: 'error', id: msg.id, message: errorText(e), code: 'internal' });
    });
  }

  return {
    handle, ready, out, guard,
    get adapter() { return adapter; },
    get python() { return py; },
    close: () => jsOps.disconnect(),
  };
}

// Worker glue. Importing this file from Node (the tests) does nothing.
if (typeof WorkerGlobalScope !== 'undefined' && globalThis instanceof WorkerGlobalScope) {
  const w = createWorker();
  globalThis.onmessage = e => w.handle(e.data);
}
