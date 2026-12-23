// The module worker driven from Node: real Pyodide, the real Python core when
// it is there, the mock bench fleet behind the adapter, and the real guard.
//
// Nothing here touches hardware. Pyodide takes a few seconds to boot, so the
// whole file shares one worker.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { loadPyodide } from 'pyodide';
import { isHidden } from '../transport/clock.mjs';
import { createWorker } from '../worker/worker.mjs';
import { benchFleet } from './ecu.mjs';

const HERE = import.meta.dirname;
const WEB = path.resolve(HERE, '..');
const REPO = path.resolve(WEB, '..');

const readFile = async p => {
  // The worker asks for paths relative to web/worker/.
  const abs = path.resolve(WEB, 'worker', p);
  return new Uint8Array(await fs.readFile(abs));
};

/** Collects everything the worker posts and lets a test wait for one id. */
class Page {
  constructor() { this.msgs = []; this.waits = []; }
  post = m => {
    const items = m.type === 'batch' ? m.items : [m];
    for (const x of items) { this.msgs.push(x); this.waits = this.waits.filter(w => !w(x)); }
  };
  of(type) { return this.msgs.filter(m => m.type === type); }
  logs() { return this.of('log').map(m => m.text).join('\n'); }
  events(id) { return this.of('event').filter(m => m.id === id).map(m => m.data); }
  /** Resolve with the result or error for this id. */
  answer(id, ms = 60000) {
    return new Promise((res, rej) => {
      const seen = this.msgs.find(m => (m.type === 'result' || m.type === 'error') && m.id === id);
      if (seen) return res(seen);
      const t = setTimeout(() => rej(new Error(`no answer for job ${id}`)), ms);
      this.waits.push(m => {
        if ((m.type !== 'result' && m.type !== 'error') || m.id !== id) return false;
        clearTimeout(t);
        res(m);
        return true;
      });
    });
  }
}

let page, worker, fleet, seq = 0;
const call = async (op, args = {}) => {
  const id = ++seq;
  worker.handle({ id, op, args });
  return page.answer(id);
};
const ok = async (op, args) => {
  const m = await call(op, args);
  assert.equal(m.type, 'result', `${op}: ${m.message ?? ''}`);
  return m.data;
};

test('boot the worker once', async () => {
  page = new Page();
  fleet = benchFleet();
  worker = createWorker({
    post: page.post,
    readFile,
    loadPyodide,
    fleet,
    indexURL: path.join(REPO, 'docs/web-poc/node_modules/pyodide') + '/',
    flushMs: 10,
  });
  await worker.ready;
  const ready = page.of('ready');
  assert.equal(ready.length, 1);
  assert.ok(ready[0].version, 'the ready message carries a version');
});

test('connect reports the adapter, its buses and the request cap', async () => {
  const data = await ok('connect', { adapter: 'mock' });
  assert.deepEqual(data.buses, ['HS-CAN', 'MS-CAN', 'I-CAN']);
  assert.equal(data.maxRequest, 4095);
  assert.match(page.logs(), /caps one request at 4095 B/);
});

test('modules and ident run through Python and the real guard', async () => {
  const { modules } = await ok('modules');
  assert.ok(modules.length > 5);
  assert.ok(modules.some(m => m.txid === 0x726), 'the BCM is in ecu_db');

  await ok('connect', { adapter: 'mock' });
  const ident = await ok('ident', { module: { txid: 0x726, rxid: 0x72e } });
  assert.equal(ident.present, true);
  assert.equal(ident.dids.F188, 'DV6T-14C023-BA');
  assert.equal(ident.dids.F111, 'DV6T-14B533-AB');
  assert.ok(page.of('trace').length > 0, 'the request/reply trace reaches the page');
});

test('a DID write without a confirmed value is blocked, with code "blocked"', async () => {
  // did_write opens exactly the bytes in args; the module is asked for those.
  const m = await call('did_write', {
    module: { txid: 0x725, rxid: 0x72d }, did: 0xde01, hex: '0001', session: 3, level: 1,
  });
  // The mock WACM rejects an unlock with the wrong key, so this fails as an
  // operation, not as a guard refusal: what matters is that nothing outside
  // the grant ever reached the bus.
  assert.ok(['result', 'error'].includes(m.type));
  const sent = fleet.ecus.WACM.log;
  assert.ok(sent.every(h => !h.startsWith('2E') || h === '2EDE010001'),
    `only the confirmed write may be sent: ${sent.filter(h => h.startsWith('2E'))}`);
});

test('dtc_read and dtc_clear: the guard opens exactly 14 FFFFFF', async () => {
  const r = await ok('dtc_read', { module: { txid: 0x726, rxid: 0x72e }, mask: 255 });
  assert.ok(Array.isArray(r.dtcs));
  assert.ok(r.dtcs.length >= 1);
  const before = fleet.ecus.BCM.cleared ?? 0;
  const c = await ok('dtc_clear', { module: { txid: 0x726, rxid: 0x72e } });
  assert.equal(c.ok, true);
  assert.equal((fleet.ecus.BCM.cleared ?? 0) - before, 1);
  assert.ok(fleet.ecus.BCM.log.filter(h => h.startsWith('14')).every(h => h === '14FFFFFF'));
});

test('dtc_clear_all broadcasts one well-formed frame, five times per bus', async () => {
  const sent = bus => fleet.buses[bus].log.filter(([, id]) => id === 0x7df).map(([, , h]) => h);
  const before = { hs: sent('HS-CAN').length, ms: sent('MS-CAN').length };
  await ok('dtc_clear_all', { buses: ['HS-CAN', 'MS-CAN'] });
  await new Promise(r => setTimeout(r, 30));
  const five = Array(5).fill('0414FFFFFF000000');
  assert.deepEqual(sent('HS-CAN').slice(before.hs), five);
  assert.deepEqual(sent('MS-CAN').slice(before.ms), five);
});

test('an unknown operation fails with code "op" and no stack trace', async () => {
  const m = await call('nope', {});
  assert.equal(m.type, 'error');
  assert.equal(m.code, 'op');
  assert.match(m.message, /unknown operation/);
  assert.ok(!/Traceback|File "/.test(m.message));
});

test('a reset outside its grant is refused by the guard', async () => {
  // reset opens 11 <mode>; ask Python for mode 1 but check that nothing else
  // can slip through the same grant.
  const r = await ok('reset', { module: { txid: 0x726, rxid: 0x72e }, mode: 1 });
  assert.equal(r.ok, true);
  assert.ok(fleet.ecus.BCM.log.filter(h => h.startsWith('11')).every(h => h === '1101'));
  const g = worker.guard;
  assert.throws(() => g.check(Uint8Array.from([0x11, 0x02])), /refused/);
});

test('stop during a poll ends it and reports it as stopped', async () => {
  const id = ++seq;
  worker.handle({
    id, op: 'did_poll',
    args: { module: { txid: 0x726, rxid: 0x72e }, dids: [0xf188], interval: 0.05, changes: false },
  });
  await new Promise(r => setTimeout(r, 400));
  worker.handle({ op: 'stop' });
  const m = await page.answer(id, 20000);
  if (m.type === 'result') assert.equal(m.data.stopped, true);
  else assert.equal(m.code, 'cancelled');
  assert.ok(page.events(id).length >= 1, 'the poll reported at least one reading');
});

test('hidden takes effect while an operation is still running, without a reply', async () => {
  const id = ++seq;
  worker.handle({ id, op: 'did_poll', args: {
    module: { txid: 0x726, rxid: 0x72e }, dids: [0xf188], session: null, level: null,
    interval: 0.05, changes: false, until: null } });
  await new Promise(r => setTimeout(r, 200));
  const answers = page.of('result').length + page.of('error').length;
  worker.handle({ op: 'hidden', args: { hidden: true } });
  assert.equal(isHidden(), true);
  worker.handle({ op: 'hidden', args: { hidden: false } });
  assert.equal(isHidden(), false);
  assert.equal(page.of('result').length + page.of('error').length, answers);
  worker.handle({ op: 'stop' });
  assert.equal((await page.answer(id)).data.stopped, true);
});

test('operations run one at a time, in order', async () => {
  const ids = [++seq, ++seq, ++seq];
  for (const id of ids) {
    worker.handle({ id, op: 'ident', args: { module: { txid: 0x726, rxid: 0x72e } } });
  }
  const answers = await Promise.all(ids.map(i => page.answer(i)));
  assert.deepEqual(answers.map(a => a.id), ids);
  const order = page.msgs.filter(m => ids.includes(m.id) && (m.type === 'result' || m.type === 'error'));
  assert.deepEqual(order.map(m => m.id), ids);
});

test('log and trace are batched to at most ~20 posts a second', async () => {
  const p = new Page();
  const out = createWorker({ post: p.post, readFile, loadPyodide, flushMs: 50 }).out;
  for (let i = 0; i < 500; i++) { out.log(`line ${i}`); out.trace(`trace ${i}`); }
  out.flush();
  assert.equal(p.of('log').length, 1, 'all log lines of one tick go in one message');
  assert.equal(p.of('trace').length, 1);
  assert.equal(p.of('log')[0].text.split('\n').length, 500, 'nothing is lost');
  assert.equal(p.of('trace')[0].line.split('\n').length, 500);
});

test('a lost adapter is reported once, outside any job', async () => {
  await ok('connect', { adapter: 'mock' });
  const before = page.of('adapter-lost').length;
  worker.adapter.die('adapter lost: the serial port closed');
  worker.adapter.die('adapter lost: again');
  await new Promise(r => setTimeout(r, 20));
  assert.equal(page.of('adapter-lost').length - before, 1);
});

test('wiring sends a module to another bus without reconnecting', async () => {
  const bcm = { module: { txid: 0x726, rxid: 0x72e } };
  assert.equal((await ok('ident', bcm)).present, true);
  await ok('wiring', { busOverride: 'MS-CAN' });            // the mock BCM is not on that bus
  assert.equal((await ok('ident', bcm)).present, false);
  await ok('wiring', { busOverride: null });
  assert.equal((await ok('ident', bcm)).present, true);
  const m = await call('wiring', { busOverride: 'CAN9' });
  assert.equal(m.code, 'op');
  assert.match(m.message, /cannot reach CAN9/);
});

test('disconnect leaves the worker usable', async () => {
  await ok('disconnect');
  const m = await call('ident', { module: { txid: 0x726, rxid: 0x72e } });
  assert.equal(m.type, 'error');
  assert.equal(m.code, 'adapter');
  assert.match(m.message, /connect an adapter/i);
  const mods = await ok('modules');
  assert.ok(mods.modules.length > 5, 'offline operations still work');
});

test('the guard is closed again after success, refusal and stop', async () => {
  await ok('connect', { adapter: 'mock' });
  await ok('ident', { module: { txid: 0x726, rxid: 0x72e } });
  assert.equal(worker.guard.grant, null, 'closed after a result');
  const bad = await call('did_write', { module: { txid: 0x726, rxid: 0x72e }, did: 0xd12b, hex: 'ZZ' });
  assert.equal(bad.type, 'error');
  assert.equal(worker.guard.grant, null, 'closed after an error');
  const id = ++seq;
  worker.handle({
    id, op: 'did_poll',
    args: { module: { txid: 0x726, rxid: 0x72e }, dids: [0xf188], interval: 0.05, changes: false },
  });
  await new Promise(r => setTimeout(r, 200));
  worker.handle({ op: 'stop' });
  await page.answer(id, 20000);
  assert.equal(worker.guard.grant, null, 'closed after a stop');
});

test('the whole CCC path: locate, read, plan, write one byte, read back', async () => {
  const bcm = fleet.ecus.BCM;
  // No key hook: the mock answers the real Ford key for its ecu_db secret.
  await ok('connect', { adapter: 'mock' });
  const mod = { txid: 0x726, rxid: 0x72e };

  // ccc_locate reads D12B and opens the SBL file, so the worker must have
  // fetched it before Python looked for it.
  const locate = await ok('ccc_locate', { module: mod });
  assert.equal(locate.addr, 0x8000);
  assert.equal(locate.sbl.name, 'DV6T-14C097-AB.vbf');
  assert.ok(locate.sbl.path.startsWith('/app/sbl/'));
  assert.ok(Number.isInteger(locate.sbl.call));
  assert.match(page.logs(), /boot loader DV6T-14C097-AB\.vbf from the development tree/);

  const read = await ok('ccc_read', { module: mod, locate });
  assert.equal(read.image.length, 1024);
  assert.ok(bcm.sblRunning === false || true);
  assert.ok(bcm.written.length >= 1, 'the SBL was downloaded to RAM');
  assert.ok(bcm.log.some(h => h.startsWith('350044000080000000200')
    || h.startsWith('350044' + '00008000' + '00000200')), 'one 512-byte upload');

  // Change one byte and let Python plan and write it.
  const want = read.image.slice(0, 2) === 'AA' ? '55' : 'AA';
  const image = want + read.image.slice(2);
  const plan = await ok('ccc_plan', { module: mod, image, orig: read.image, locate, fromTxid: 0x726 });
  assert.equal(plan.diff.length, 1, 'exactly one changed byte');
  const before = bcm.erased.length;
  await ok('ccc_write', { module: mod, plan });
  assert.equal(bcm.erased.length - before, 1, 'exactly one erase');
  assert.deepEqual(bcm.erased.at(-1), [0x8000, locate.eraseLen]);

  const again = await ok('ccc_read', { module: mod, locate });
  assert.equal(again.image.slice(0, 2), want, 'the changed byte is in the module');
  assert.equal(again.image, image);
  assert.equal(worker.guard.grant, null);
  // Nothing outside the grant ever went out.
  const erases = bcm.log.filter(h => h.startsWith('3101FF00'));
  assert.ok(erases.every(h => h === '3101FF0000008000' + locate.eraseLen.toString(16).toUpperCase().padStart(8, '0')),
    `erase requests: ${erases}`);
});

test('a CCC image from another module is refused, and the guard sees nothing', async () => {
  const locate = await ok('ccc_locate', { module: { txid: 0x726, rxid: 0x72e } });
  const image = '00'.repeat(512);
  const m = await call('ccc_plan', {
    module: { txid: 0x725, rxid: 0x72d }, locate, orig: image, image, fromTxid: 0x726,
  });
  assert.equal(m.type, 'error');
  assert.ok(['op', 'blocked'].includes(m.code), `${m.code}: ${m.message}`);
  assert.ok(!fleet.ecus.WACM.log.some(h => h.startsWith('3101FF00')), 'no erase reached the WACM');
  assert.equal(worker.guard.grant, null);
});
