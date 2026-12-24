// packedDefs: the definitions database in Cache Storage, one entry per build.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { packedDefs } from '../worker/worker.mjs';

const sha256 = async b => createHash('sha256').update(b).digest('hex');
const OLD = new Uint8Array([1, 2, 3]);
const NEW = new Uint8Array([4, 5, 6, 7]);

/** Like a real Cache: URLs are matched without their fragment. */
const fakeCache = () => {
  const m = new Map();
  const k = u => String(u).split('#')[0];
  return {
    m,
    match: async u => m.get(k(u))?.clone(),
    put: async (u, r) => { m.set(k(u), r); },
    delete: async u => m.delete(k(u)),
    keys: async () => [...m.keys()],
  };
};

test('a new build is fetched although the old one sits under a #hash key', async () => {
  const store = fakeCache();
  const want = await sha256(NEW);
  await store.put(`defs.sqlite.gz#${want}`, new Response(OLD));   // how the old code kept it
  let fetches = 0;
  const fetchGz = async () => { fetches++; return NEW; };

  const a = await packedDefs({ want, store, fetchGz, sha256 });
  assert.deepEqual(a, { gz: NEW, cached: false });
  assert.deepEqual([...store.m.keys()], [`defs.sqlite.gz?sha256=${want}`], 'older builds dropped');

  const b = await packedDefs({ want, store, fetchGz, sha256 });
  assert.deepEqual(b, { gz: NEW, cached: true });
  assert.equal(fetches, 1);
});

test('a cached copy that does not match is fetched again', async () => {
  const store = fakeCache();
  const want = await sha256(NEW);
  await store.put(`defs.sqlite.gz?sha256=${want}`, new Response(OLD));
  const r = await packedDefs({ want, store, fetchGz: async () => NEW, sha256 });
  assert.deepEqual(r, { gz: NEW, cached: false });
  assert.deepEqual(new Uint8Array(await (await store.match(`defs.sqlite.gz?sha256=${want}`)).arrayBuffer()), NEW);
});

test('a wrong file from the server is refused and not kept', async () => {
  const store = fakeCache();
  const want = await sha256(NEW);
  await assert.rejects(packedDefs({ want, store, fetchGz: async () => OLD, sha256 }),
    /does not match its sha256 .*the build on this server is broken/);
  assert.equal(store.m.size, 0);
});
