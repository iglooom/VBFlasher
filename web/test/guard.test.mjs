// The send guard: what each operation may put on the wire, byte for byte.
// Every op gets a short allow list and a longer deny list.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Guard, BlockedError } from '../transport/guard.mjs';
import { grantFor, describe } from '../worker/grants.mjs';

const b = h => Uint8Array.from(h.replace(/\s/g, '').match(/../g), x => parseInt(x, 16));
const guard = grant => { const g = new Guard(); g.open(grant); return g; };

const allows = (g, list) => {
  for (const h of list) assert.doesNotThrow(() => g.check(b(h)), `should allow ${h}`);
};
const denies = (g, list) => {
  for (const h of list) {
    assert.throws(() => g.check(b(h)), e => e instanceof BlockedError && e.code === 'blocked', `should block ${h}`);
  }
};

test('default is read-only', () => {
  const g = new Guard();
  allows(g, ['3E00', '3E80', '22F188', '1902FF', '22DE00']);
  denies(g, [
    '1003', '2701', '2E DE01 00', '14FFFFFF', '1101', '31 01 FF00 00008000 00000400',
    '34 00 44 00008000 00000200', '36010203', '37', '35 00 44 00008000 00000200',
    '2F DE01 03 01', '23 44 00008000 0200', '3D 44 00008000 01', '31010304',
  ]);
  assert.equal(describe(null), 'read-only');
});

test('read ops open a session and one unlock level only', () => {
  const grant = grantFor('did_read', { module: { txid: 0x726 }, dids: [0xde00], session: 0x60, level: 1 });
  const g = guard(grant);
  allows(g, ['1001', '1003', '1060', '2701', '2702 11223344', '22DE00', '3E80']);
  denies(g, [
    '1002', '1062', '10', '100160',          // other and malformed sessions
    '2703', '2704 1122', '2705', '27',       // other levels
    '2701 00',                               // requestSeed carries no data
    '2702',                                  // sendKey with no key
    '2EDE0100', '14FFFFFF', '1101', '37', '36010203',
  ]);
});

test('read ops without session or level stay on the default', () => {
  assert.equal(grantFor('did_read', { dids: [1] }), null);
  assert.equal(grantFor('ident', { module: {} }), null);
  assert.equal(grantFor('modules', {}), null);
  assert.equal(grantFor('cfg_decode', { defId: 1 }), null);
});

test('cfg_read also opens the 10 03 / 27 03 retry', () => {
  const g = guard(grantFor('cfg_read', { module: {}, defId: 1, dids: [1], session: 'auto', level: 'auto' }));
  allows(g, ['1001', '1003', '2703', '2704 1122', '22F188']);
  denies(g, ['1002', '1060', '2701', '2705', '2EF18800', '14FFFFFF']);

  const g2 = guard(grantFor('cfg_read', { module: {}, defId: 1, dids: [1], session: 0x60, level: 1 }));
  allows(g2, ['1060', '2701', '2702 1122', '2703', '2704 1122']);
  denies(g2, ['1002', '2705', '2706 1122']);
});

test('did_write opens exactly the confirmed bytes', () => {
  const g = guard(grantFor('did_write', { module: {}, did: 0xde01, hex: '002A', session: 3, level: 1 }));
  allows(g, ['1003', '2701', '2702 AABBCCDD', '2EDE01002A', '22DE01']);
  denies(g, [
    '2EDE01002B',          // one byte different
    '2EDE01002A00',        // longer
    '2EDE01',              // shorter
    '2EDE00002A',          // another DID
    '2EDE0100',            // truncated value
    '14FFFFFF', '1101', '340044000080000000200', '36010203', '37',
    '1002', '2703',
  ]);
});

test('cfg_write covers every group of the plan and nothing else', () => {
  const plan = {
    groups: [
      { session: 3, level: 1, items: [{ did: 0xde01, old: '00', new: '01' }] },
      { session: 0x60, level: 3, items: [{ did: 0xde02, old: '0000', new: 'BEEF' }] },
    ],
  };
  const g = guard(grantFor('cfg_write', { module: {}, plan }));
  allows(g, ['1003', '1060', '2701', '2703', '2704 1122', '2EDE0101', '2EDE02BEEF']);
  denies(g, ['2EDE0100', '2EDE02BEEE', '2EDE03BEEF', '1002', '2705', '14FFFFFF', '1101']);
  assert.throws(() => grantFor('cfg_write', { plan: { groups: [] } }), /empty/);
  assert.throws(() => grantFor('did_write', { did: 0xde01, hex: 'ABC' }), /whole bytes/);
});

test('dtc_clear is one request and dtc_clear_all is broadcast only', () => {
  const g = guard(grantFor('dtc_clear', { module: {} }));
  allows(g, ['14FFFFFF', '1902FF']);
  denies(g, ['14FFFFFE', '14FFFF', '14FFFFFF00', '1101', '2EDE0100', '1003']);
  assert.throws(() => g.checkBroadcast(0x7df, b('14FFFFFF')), BlockedError);

  const all = new Guard();
  all.open(grantFor('dtc_clear_all', { buses: ['HS-CAN'] }));
  assert.doesNotThrow(() => all.checkBroadcast(0x7df, b('14FFFFFF')));
  assert.doesNotThrow(() => all.checkBroadcast(0x7df, b('3E80')));
  assert.throws(() => all.checkBroadcast(0x7df, b('14FFFFFE')), BlockedError);
  assert.throws(() => all.checkBroadcast(0x7e0, b('14FFFFFF')), BlockedError);
  assert.throws(() => all.checkBroadcast(0x7df, b('1101')), BlockedError);
  denies(all, ['14FFFFFF']);                      // addressed clear is NOT part of clear-all
});

test('reset opens exactly one mode', () => {
  const g = guard(grantFor('reset', { module: {}, mode: 1 }));
  allows(g, ['1101']);
  denies(g, ['1102', '1103', '11', '110100', '14FFFFFF']);
  const g2 = guard(grantFor('reset', { module: {}, mode: 3 }));
  allows(g2, ['1103']);
  denies(g2, ['1101']);
});

const LOCATE = {
  addr: 0x8000, hw: 'DV6T-14B533-AB', eraseLen: 0x4000,
  sbl: { name: 'MOCK-14C224-AA', call: 0x40008200, blocks: [[0x40000000, 0x100], [0x40000100, 0x80]] },
};

test('ccc_read opens the SBL path and one 512-byte upload', () => {
  const g = guard(grantFor('ccc_read', { module: {}, locate: LOCATE }));
  allows(g, [
    '1001', '1002', '1003', '2701', '2702 AABB',
    '34 00 44 40000000 00000100',                    // SBL block 1
    '34 10 44 40000100 00000080',                    // compressed dfi, same block
    '360102', '37',
    '31 01 0301 40008200', '31 01 0301 4000',        // 4-byte and halfword call
    '35 00 44 00008000 00000200',                    // 512-byte upload of the CCC
    '1101',
  ]);
  denies(g, [
    '31 01 FF00 00008000 00004000',                  // erase is NOT part of a read
    '31010304',                                      // finalise is not either
    '34 00 44 00008000 00000200',                    // writing the CCC itself
    '34 00 44 40000000 00000200',                    // other length for an SBL block
    '34 00 44 40000200 00000100',                    // other address
    '35 00 44 00008000 00000400',                    // bigger upload
    '35 00 44 00009000 00000200',                    // other address
    '31 01 0301 40008204', '31 01 0301 00000000',    // other entry point
    '1102', '2703', '1060', '2EDE0100', '14FFFFFF',
  ]);
});

test('ccc_write adds erase, the 512-byte download and finalise', () => {
  const plan = { locate: LOCATE, image: '00'.repeat(512), diff: [] };
  const g = guard(grantFor('ccc_write', { module: {}, plan }));
  allows(g, [
    '31 01 FF00 00008000 00004000', '34 00 44 00008000 00000200', '31010304',
    '34 00 44 40000000 00000100', '31 01 0301 40008200', '35 00 44 00008000 00000200', '1101',
  ]);
  denies(g, [
    '31 01 FF00 00008000 00004001',                  // other erase length
    '31 01 FF00 00009000 00004000',                  // other erase address
    '3101FF00',                                      // truncated
    '34 00 44 00008000 00000400',                    // more than 512 bytes
    '31010305', '310103',
    '1102', '2705',
  ]);
});

test('36 may never send more than the last 34 announced', () => {
  const g = guard(grantFor('ccc_write', { module: {}, plan: { locate: LOCATE } }));
  assert.throws(() => g.check(b('360100')), /no transfer is open/);   // 36 before any 34
  g.check(b('34 00 44 00008000 00000200'));                            // 512 bytes
  const chunk = h => b('3601' + h);
  g.check(chunk('00'.repeat(256)));
  g.check(chunk('00'.repeat(256)));
  assert.throws(() => g.check(chunk('00')), BlockedError);             // 513th byte
  g.check(b('37'));
  assert.throws(() => g.check(chunk('00')), /no transfer is open/);     // closed again

  g.check(b('34 00 44 40000000 00000100'));                             // 256 bytes
  assert.throws(() => g.check(chunk('00'.repeat(257))), /exceed/);      // one request too long
  g.check(chunk('00'.repeat(256)));
  assert.throws(() => g.check(chunk('00')), BlockedError);
});

test('an upload opens only the data-less 36, and only after its own 35', () => {
  const g = guard(grantFor('ccc_read', { module: {}, locate: LOCATE }));
  assert.throws(() => g.check(b('3601')), /no transfer is open/);
  g.check(b('35 00 44 00008000 00000200'));
  for (let bc = 1; bc <= 4; bc++) g.check(b('36' + bc.toString(16).padStart(2, '0')));
  assert.throws(() => g.check(b('3601 00')), /carries no data/);        // a write dressed as a read
  g.check(b('37'));
  assert.throws(() => g.check(b('3601')), /no transfer is open/);
  // A download in the same grant still bounds its bytes.
  g.check(b('34 00 44 40000100 00000080'));
  assert.throws(() => g.check(b('3601' + '00'.repeat(129))), /exceed/);
});

test('closing the grant makes the transport read-only again', () => {
  const g = new Guard();
  g.open(grantFor('did_write', { did: 0xde01, hex: '00', session: 3, level: 1 }));
  g.check(b('2EDE0100'));
  g.close();
  denies(g, ['2EDE0100', '1003', '2701']);
  allows(g, ['22DE01', '3E00', '1902FF']);
});

test('wrap() refuses before the transport sees anything', async () => {
  const sent = [];
  const g = new Guard();
  const t = g.wrap({ send: p => { sent.push(p); return Promise.resolve(); }, recv: async () => undefined, flush() {}, close() {} });
  await t.send(b('22F188'));
  await assert.rejects(() => t.send(b('2EDE0100')), BlockedError);
  assert.equal(sent.length, 1);
  assert.equal(g.blocked, 1);
});

test('the grant describes itself for the log', () => {
  const text = describe(grantFor('ccc_write', { plan: { locate: LOCATE } }));
  assert.match(text, /10 01\/02\/03/);
  assert.match(text, /27 01\/02/);
  assert.match(text, /34 0x100 B @0x40000000/);
  assert.match(text, /31 01 FF 00 00 00 80 00 00 00 40 00/);
});
