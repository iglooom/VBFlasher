// worker/files.mjs and the worker's checks on what it brings back.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadPyodide } from '../node_modules/pyodide/pyodide.mjs';
import { createWorker } from '../worker/worker.mjs';
import { VbfFiles, MAX_CHECKED, partNumber } from '../worker/files.mjs';
import { benchFleet } from './ecu.mjs';

const REPO = path.resolve(import.meta.dirname, '../..');
const PN = 'DV6T-14C097-AB';
const good = new Uint8Array(await fs.readFile(path.join(REPO, 'sbl', `${PN}.vbf`)));
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
const gone = () => json({ ok: false }, 404);
const file = (b, claim = b.length) => new Response(b, { headers: { 'content-length': String(claim) } });

/** A fetch that answers from a table of path -> () => Response. */
const service = routes => {
  const hits = [];
  const f = async url => { const p = String(url).split('/ids/')[1]; hits.push(p); return (routes[p] ?? gone)(); };
  return Object.assign(f, { hits });
};
/** Just enough of Cache Storage. */
const memoryCaches = () => {
  const m = new Map();
  return { m, open: async () => ({
    match: async k => m.get(k)?.clone(), put: async (k, r) => { m.set(k, r); }, delete: async k => m.delete(k) }) };
};
const make = (routes, caches = null) => {
  const fetch = service(routes);
  return { fetch, files: new VbfFiles({ fetch, caches, url: p => `http://x/worker/${p}`.replace('worker/../', '') }) };
};

test('part numbers are normalised, anything else is refused', () => {
  assert.equal(partNumber(' dv6t-14c097-ab.VBF '), PN);
  for (const bad of ['', '../x', 'DV6T', 'DV6T-14C097-AB/..', 'http://x/a']) assert.throws(() => partNumber(bad), /not a part number/);
});

test('IDS first, then the newest FDRS release, then the cache', async () => {
  const caches = memoryCaches();
  const objects = [{ extension: 'OTA', blob_name: 'n.OTA', timestamp_utc: '2030' },
    { extension: 'VBF', blob_name: 'n_1.VBF', timestamp_utc: '2020' }, { extension: 'VBF', blob_name: 'n_2.VBF', timestamp_utc: '2021' }];
  const { files, fetch } = make({ [`api/fdrs/${PN}`]: () => json({ objects }), 'fdrs/n_2.VBF': () => file(good) }, caches);
  const f = await files.get(PN);
  assert.equal(f.source, 'FDRS');
  assert.deepEqual(f.bytes, good);
  await files.keep(PN, f.bytes);
  const n = fetch.hits.length;
  assert.equal((await files.get(PN)).source, 'cache');
  assert.equal(fetch.hits.length, n);
});

test('every way to fail says why', async () => {
  const why = async (routes, re, opts) => assert.rejects(() => make(routes).files.get(PN, opts), re);
  await why({ [`api/fdrs/${PN}`]: () => json({ objects: null }) }, /does not have this part number/);
  await why({ [`file/${PN}`]: () => new Response('x', { status: 502 }) }, /HTTP 502/);
  await why({ [`file/${PN}`]: () => new Response('<html>', { status: 404 }) }, /does not pass ids\/ on/);
  await why({ [`file/${PN}`]: () => file(good.subarray(0, 500), good.length) }, /stopped at 500 of/);
  await why({ [`file/${PN}`]: () => { throw new Error('offline'); } }, /cannot be reached \(offline\)/);
  await why({ [`file/${PN}`]: () => file(good) }, /Stopped/, { cancelled: () => true });
});

test('a very large file is handed to the browser, not loaded', async () => {
  const r = await make({ [`file/${PN}`]: () => file(good, MAX_CHECKED + 1) }).files.get(PN);
  assert.deepEqual([r.large, r.href, r.bytes], [true, `ids/file/${PN}`, undefined]);
});

test('the worker accepts only an intact file of the right part, and only the known SBL', async () => {
  let body = good;
  const fetch = service({ [`file/${PN}`]: () => file(body), 'file/F1FT-14C097-AA': () => file(good) });
  const waits = new Map();
  let seq = 0, log = '';
  let pins = { [PN]: Buffer.from(await crypto.subtle.digest('SHA-256', good)).toString('hex') };
  const w = createWorker({
    fetch, loadPyodide, fleet: benchFleet(), flushMs: 5,
    indexURL: path.join(REPO, 'web/node_modules/pyodide') + '/',
    readFile: async p => (p.endsWith('sbl.sha256.json') ? new TextEncoder().encode(JSON.stringify(pins))
      : p.includes('/sbl/') ? Promise.reject(new Error('not deployed'))
        : new Uint8Array(await fs.readFile(new URL(p, pathToFileURL(path.join(REPO, 'web/worker/worker.mjs')))))),
    post: m => { if (m.type === 'log') log += `${m.text}\n`; if (m.id) waits.get(m.id)?.(m); },
  });
  await w.ready;
  const call = (op, args = {}) => new Promise(r => {
    const id = ++seq;
    waits.set(id, m => { if (m.type !== 'event') r(m); });
    w.handle({ id, op, args });
  });

  const ok = (await call('vbf_get', { pn: PN })).data;                  // needs no adapter
  assert.deepEqual([ok.info.part, ok.info.type, ok.info.ecu], [PN, 'SBL', 0x726]);
  assert.deepEqual(ok.bytes, good);
  assert.match((await call('vbf_get', { pn: 'F1FT-14C097-AA' })).message, /is for part DV6T-14C097-AB/);
  body = Uint8Array.from(good); body[body.length - 100] ^= 1;
  assert.match((await call('vbf_get', { pn: PN })).message, /damaged/);

  // The CCC path: a boot loader that differs from the known one is not used.
  await call('connect', { adapter: 'mock' });
  const module = { txid: 0x726, rxid: 0x72e };
  body = good;
  const real = pins;
  pins = { [PN]: '00'.repeat(32) };
  const refused = await call('ccc_locate', { module });
  assert.equal(refused.type, 'error');
  assert.match(refused.message, /DV6T-14C097-AB\.vbf could not be downloaded/);
  assert.match(log, /differs from the known boot loader; not used/);
  w.close();

  assert.ok(real[PN]);
});
