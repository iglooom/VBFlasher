// Transport: ISO-TP, gs_usb, the STN chip, and the three adapters.
// Nothing here touches hardware: ../test/ecu.mjs emulates the bus, the gs_usb
// device and the STN chip.
import test from 'node:test';
import assert from 'node:assert/strict';
import { benchFleet, MockBus, MockEcu, MockUsbDevice, FakeStn, FakeSerialPort, Pump, fordKey } from './ecu.mjs';
import { IsoTp } from '../transport/isotp.mjs';
import { GsUsb } from '../transport/gsusb.mjs';
import { StnSerial, StnIsoTp } from '../transport/stn.mjs';
import { StnAdapter, GsUsbAdapter, MockAdapter, BUS_CHANNEL } from '../transport/adapter.mjs';

const hex = p => [...p].map(b => b.toString(16).padStart(2, '0')).join('').toUpperCase();
const b = h => Uint8Array.from(h.replace(/\s/g, '').match(/../g), x => parseInt(x, 16));
const text = p => new TextDecoder().decode(p);

process.on('unhandledRejection', e => { throw e; });     // the contract: never any

// --------------------------------------------------------------------------
test('the mock modules use the real Ford keygen', () => {
  // The vector ford_seckey.selftest() asserts.
  assert.equal(hex(fordKey([0x1f, 0x7c, 0x69], '0000FA5FC0')), '9A64CE');
  assert.throws(() => fordKey([1, 2, 3], 'AABB'), /5 bytes/);
});

// --------------------------------------------------------------------------
test('gs_usb bit timing matches the kernel driver and is checked against BT_CONST', async () => {
  const bt = {
    clock: 36000000, tseg1Min: 1, tseg1Max: 16, tseg2Min: 1, tseg2Max: 8,
    sjwMax: 4, brpMin: 1, brpMax: 1024, brpInc: 1,
  };
  assert.deepEqual(GsUsb.timing(bt, 500000), { prop: 3, seg1: 3, seg2: 1, sjw: 1, brp: 9 });
  assert.deepEqual(GsUsb.timing(bt, 125000), { prop: 6, seg1: 7, seg2: 2, sjw: 1, brp: 18 });
  // 87.5 % sample point in both cases
  for (const br of [500000, 125000]) {
    const t = GsUsb.timing(bt, br);
    const tq = 1 + t.prop + t.seg1 + t.seg2;
    assert.equal(bt.clock / (t.brp * tq), br);
    assert.equal((1 + t.prop + t.seg1) / tq, 0.875);
  }
  assert.equal(GsUsb.check(bt, { prop: 3, seg1: 3, seg2: 1, sjw: 1, brp: 9 }), null);
  assert.match(GsUsb.check(bt, { prop: 3, seg1: 3, seg2: 9, sjw: 1, brp: 9 }), /tseg2/);
  assert.match(GsUsb.check(bt, { prop: 10, seg1: 10, seg2: 1, sjw: 1, brp: 9 }), /tseg1/);
  assert.match(GsUsb.check(bt, { prop: 3, seg1: 3, seg2: 1, sjw: 9, brp: 9 }), /sjw/);
  assert.match(GsUsb.check(bt, { prop: 3, seg1: 3, seg2: 1, sjw: 1, brp: 2000 }), /brp/);
  // A controller whose limits cannot express 500 k must say so, not guess.
  assert.throws(() => GsUsb.timing({ ...bt, tseg1Max: 4 }, 500000), /no bit timing/);
  // And the written registers really are those values.
  const { buses } = benchFleet();
  const dev = new MockUsbDevice({ channels: { 0: buses['HS-CAN'] } });
  const can = await new GsUsb(dev).open();
  await can.start(0, 500000);
  assert.deepEqual(dev.timing[0], [3, 3, 1, 1, 9]);
  await can.close();
});

test('gs_usb reads a module, dispatches by channel and counts error frames', async () => {
  const { buses, ecus } = benchFleet();
  const dev = new MockUsbDevice({ channels: { 0: buses['HS-CAN'], 1: buses['MS-CAN'], 2: buses['I-CAN'] } });
  const can = await new GsUsb(dev).open();
  assert.equal(can.channels, 3);
  await can.start(0, 500000);
  await can.start(1, 125000);

  const bcm = can.isotp(0, 0x726, 0x72e);
  const ipc = can.isotp(1, 0x720, 0x728);
  await bcm.send(b('22F188'));
  await ipc.send(b('22F188'));
  const r1 = await bcm.recv(1000), r2 = await ipc.recv(1000);
  assert.equal(text(r1.subarray(3)), 'DV6T-14C023-BA');
  assert.equal(text(r2.subarray(3)), 'GJ5T-14C026-AB');
  assert.equal(ecus.WACM.log.length, 0, 'the I-CAN module must not hear HS-CAN traffic');

  dev.error(0);
  await bcm.send(b('22F110'));
  assert.ok(await bcm.recv(1000));
  assert.equal(can.errors, 1);
  bcm.close(); ipc.close();
  await can.close();
});

test('gs_usb sends and receives long messages, with block size and STmin', async () => {
  const bus = new MockBus({ bitrate: 0 });
  const ecu = new MockEcu({ txid: 0x726, rxid: 0x72e, fcBs: 4, fcSt: 1, requireUnlock: [] }).attach(bus);
  ecu.dids.F188 = 'X'.repeat(300);                       // 300-byte reply: 44 frames
  ecu.writable = ['DE10'];
  ecu.sessions = [1, 3];
  const dev = new MockUsbDevice({ channels: { 0: bus } });
  const can = await new GsUsb(dev).open();
  await can.start(0, 500000);
  const t = can.isotp(0, 0x726, 0x72e);

  await t.send(b('22F188'));
  const long = await t.recv(5000);
  assert.equal(long.length, 303);
  assert.equal(text(long.subarray(3)), 'X'.repeat(300));

  // 1 KB request: 147 consecutive frames through a block size of 4
  await t.send(b('10 03'));
  assert.equal(hex(await t.recv(1000)).slice(0, 4), '5003');
  const payload = Uint8Array.from({ length: 1024 }, (_, i) => i & 255);
  await t.send(Uint8Array.from([0x2e, 0xde, 0x10, ...payload]));
  assert.equal(hex(await t.recv(5000)), '6EDE10');
  assert.equal(hex(ecu.dids.DE10), hex(payload));
  t.close();
  await can.close();
});

test('a keepalive never lands inside a segmented transfer', async () => {
  const bus = new MockBus({ bitrate: 500000 });
  const ecu = new MockEcu({ txid: 0x726, rxid: 0x72e, fcBs: 2, fcSt: 1, requireUnlock: [], sessions: [1, 3] }).attach(bus);
  ecu.writable = ['DE10'];
  const dev = new MockUsbDevice({ channels: { 0: bus } });
  const can = await new GsUsb(dev).open();
  await can.start(0, 500000);
  const t = can.isotp(0, 0x726, 0x72e);
  await t.send(b('1003'));
  await t.recv(1000);

  const payload = Uint8Array.from({ length: 700 }, (_, i) => i & 255);
  const write = t.send(Uint8Array.from([0x2e, 0xde, 0x10, ...payload]));
  const keepalives = [];
  for (let i = 0; i < 20; i++) keepalives.push(t.send(b('3E80')));   // the Keepalive task
  await Promise.all([write, ...keepalives]);
  await t.recv(2000);
  assert.equal(hex(ecu.dids.DE10), hex(payload), 'the write must arrive unbroken');
  assert.equal(ecu.seqErr ?? 0, 0, 'no sequence error');
  // Every keepalive went out after the transfer, not inside it.
  const frames = bus.log.filter(([, id]) => id === 0x726).map(([, , h]) => h);
  const firstKa = frames.findIndex(h => h.startsWith('023E80'));
  const lastCf = frames.map(h => h.slice(0, 2)).lastIndexOf('2f'.toUpperCase()) ;
  assert.ok(firstKa > 0);
  assert.ok(frames.slice(0, firstKa).every(h => !h.startsWith('023E80')));
  assert.ok(lastCf < firstKa || frames.slice(firstKa).every(h => h.startsWith('023E80')),
    'no consecutive frame after the first keepalive');
  t.close();
  await can.close();
});

test('gs_usb: unplug mid-transfer settles everything and reports the loss once', async () => {
  const bus = new MockBus({ bitrate: 500000 });
  const ecu = new MockEcu({ txid: 0x726, rxid: 0x72e, requireUnlock: [], sessions: [1, 3] }).attach(bus);
  ecu.writable = ['DE10'];
  const dev = new MockUsbDevice({ channels: { 0: bus } });
  const can = await new GsUsb(dev).open();
  let lost = 0;
  can.onLost = () => lost++;
  await can.start(0, 500000);
  const t = can.isotp(0, 0x726, 0x72e);
  const payload = Uint8Array.from({ length: 2000 }, (_, i) => i & 255);
  const write = t.send(Uint8Array.from([0x2e, 0xde, 0x10, ...payload]));
  setTimeout(() => { bus.down = true; dev.unplug(); can.die(new Error('The device was disconnected.')); }, 5);
  await assert.rejects(() => write, /ECOMM/);
  assert.equal(await t.recv(50), undefined, 'recv settles instead of hanging');
  assert.equal(lost, 1, 'onLost fires exactly once');
  can.die(new Error('again'));
  assert.equal(lost, 1);
  await assert.rejects(() => t.send(b('22F188')), /ECOMM/);
  t.close();
});

test('ISO-TP rejects with ECOMM when the module sends no flow control', async () => {
  const bus = new MockBus({ bitrate: 0 });
  const link = { send: async () => {}, add() {}, remove() {} };     // nothing answers
  const t = new IsoTp(link, 0x726, 0x72e, { fcTimeout: 20 });
  await assert.rejects(() => t.send(new Uint8Array(40)), /ECOMM.*flow control/);
  t.close();
  assert.ok(bus);
});

test('ISO-TP honours a wait frame and refuses an overflow', async () => {
  const sent = [];
  let listener = null;
  const link = { send: async (id, d) => { sent.push(hex(d)); }, add: f => { listener = f; }, remove() {} };
  const t = new IsoTp(link, 0x726, 0x72e, { fcTimeout: 200 });
  const p = t.send(new Uint8Array(20));
  setTimeout(() => listener(0x72e, b('3100 00')), 5);               // wait, then clear to send
  setTimeout(() => listener(0x72e, b('3000 00')), 15);
  await p;
  assert.equal(sent.length, 1 + 2);

  const t2 = new IsoTp(link, 0x726, 0x72e, { fcTimeout: 200 });
  const p2 = t2.send(new Uint8Array(20));
  setTimeout(() => listener(0x72e, b('3200 00')), 5);
  await assert.rejects(() => p2, /ECOMM.*overflow/);
  t.close(); t2.close();
});

// --------------------------------------------------------------------------
// STN serial adapter
// --------------------------------------------------------------------------
const stnRig = (opts = {}) => {
  const bus = new MockBus({ bitrate: 0, ...opts.bus });
  const ecus = {};
  for (const [name, o] of Object.entries(opts.ecus ?? { BCM: { txid: 0x726, rxid: 0x72e } })) {
    ecus[name] = new MockEcu({ requireUnlock: [], sessions: [1, 3, 0x60], ...o }).attach(bus);
  }
  const chip = new FakeStn({ bus, ...opts.chip }).attach();
  const port = new FakeSerialPort(chip);
  return { bus, ecus, chip, port };
};

test('STN start-up works from dirty states and never sends STFAC', async () => {
  for (const dirt of ['clean', 'baud', 'running', 'lastCommand']) {
    const { chip, port, ecus } = stnRig({
      chip: dirt === 'baud' ? { baud: 115200 } : {},
      ecus: { BCM: { txid: 0x726, rxid: 0x72e, dids: { F188: 'DV6T-14C023-BA' } } },
    });
    if (dirt === 'running') { chip.listening = true; chip.rcount = Infinity; }
    if (dirt === 'lastCommand') chip.last = 'ATI';
    const s = new StnSerial(port, () => {});
    await s.probe();
    assert.equal(s.chip, 'STN1170 v5.10.1', dirt);
    assert.equal(s.maxRequest, 2046, dirt);
    await s.configure('HS-CAN', 0x726, 0x72e);
    assert.ok(!chip.commands.includes('STFAC'), `${dirt}: STFAC must never be sent`);
    assert.ok(!chip.commands.includes(''), `${dirt}: a bare CR repeats the last command`);
    assert.ok(chip.commands.some(c => /^STCTOR 1000,1000$/.test(c)), `${dirt}: STCTOR`);
    assert.ok(chip.commands.includes('STCSEGR 1') && chip.commands.includes('STCSEGT 1'), `${dirt}: segmentation`);
    assert.equal(chip.fcPair, '726,72E', dirt);
    assert.equal(chip.rxFilter, 0x72e, dirt);
    assert.equal(chip.proto, 'STP33', dirt);
    assert.ok(chip.commands.includes('ATAT0'), `${dirt}: ATAT0`);
    assert.equal(port.signalCalls, 0, `${dirt}: no DTR/RTS handling`);
    const t = new StnIsoTp(s);
    await t.send(b('22F188'));
    assert.equal(text((await t.recv(1000)).subarray(3)), 'DV6T-14C023-BA', dirt);
    await s.stop();
    assert.ok(ecus.BCM.log.length >= 1);
  }
});

test('STN refuses a plain ELM327 clone', async () => {
  const { port } = stnRig({ chip: { chip: '?' } });
  const s = new StnSerial(port, () => {});
  await assert.rejects(() => s.probe(), /plain ELM327/);
  await s.close();
});

test('STN reports a 4 KB message size for an STN2120', async () => {
  const { port } = stnRig({ chip: { chip: 'STN2120 v5.6.3', maxMessage: 4094 } });
  const s = new StnSerial(port, () => {});
  await s.probe();
  assert.equal(s.maxRequest, 4094);
  await s.stop();
});

test('STN accepts older firmware without STCTOR (ELS27, STN2120 v4.1.1 at 2 Mbaud)', async () => {
  const { port, chip } = stnRig({
    chip: { chip: 'STN2120 v4.1.1', baud: 2000000, maxMessage: 4094, unknown: ['STCTOR'] },
    ecus: { BCM: { txid: 0x726, rxid: 0x72e, dids: { F188: 'Z'.repeat(100) } } },
  });
  const notes = [];
  const s = new StnSerial(port, t => notes.push(t));
  await s.probe();
  assert.equal(s.baudRate, 2000000);
  assert.equal(s.maxRequest, 4094);
  assert.equal(chip.fcTimeouts, null);
  assert.ok(notes.some(t => /has no STCTOR/.test(t)), notes.join('\n'));
  await s.configure('HS-CAN', 0x726, 0x72e);
  const t = new StnIsoTp(s);
  await t.send(b('22F188'));
  assert.equal(text((await t.recv(2000)).subarray(3)), 'Z'.repeat(100));
  await s.stop();
});

test('STN sends a long request through l:/DATA> and receives a long reply', async () => {
  const { port, ecus, chip } = stnRig({
    ecus: { BCM: { txid: 0x726, rxid: 0x72e, dids: { F188: 'Y'.repeat(200) }, writable: ['DE10'] } },
  });
  const s = new StnSerial(port, () => {});
  await s.probe();
  await s.configure('HS-CAN', 0x726, 0x72e);
  const t = new StnIsoTp(s);

  await t.send(b('22F188'));
  const r = await t.recv(2000);
  assert.equal(r.length, 203);
  assert.equal(text(r.subarray(3)), 'Y'.repeat(200));

  await t.send(b('1003'));
  await t.recv(1000);
  const payload = Uint8Array.from({ length: 1500 }, (_, i) => i & 255);
  await t.send(Uint8Array.from([0x2e, 0xde, 0x10, ...payload]));
  assert.equal(hex(await t.recv(5000)), '6EDE10');
  assert.equal(hex(ecus.BCM.dids.DE10), hex(payload));
  assert.ok(chip.commands.some(c => /l:1503/.test(c)), 'the long request uses l:<n>');
  assert.ok(chip.commands.every(c => !/t:(3[3-9]\d{3}|[4-9]\d{4})/.test(c)), 't: stays at or below 32767');

  // Beyond the chip's message size the driver refuses without sending anything.
  const before = chip.commands.length;
  await assert.rejects(() => t.send(new Uint8Array(3000)), /exceeds this adapter/);
  assert.equal(chip.commands.length, before);
  await s.stop();
});

test('STN keeps the final answer when a read gets 0x78', async () => {
  const notes = [];
  const { port, ecus, chip } = stnRig({
    ecus: { BCM: { txid: 0x726, rxid: 0x72e, dids: { F188: 'DV6T-14C023-BA' }, pending: { 0x22: 1 } } },
  });
  const s = new StnSerial(port, t => notes.push(t));
  await s.probe();
  await s.configure('HS-CAN', 0x726, 0x72e);
  const t = new StnIsoTp(s);

  // The fast path (r:1) ends at the chip's prompt on 7F 22 78, which would
  // lose the answer; the driver repeats the read on the listening path, so the
  // caller still gets it. 0x78 itself may reach the caller, exactly as the CLI
  // expects (it resets its own wait clock), so drain them as vbf.Ecu.req does.
  const read = async () => {
    await t.send(b('22F188'));
    for (;;) {
      const r = await t.recv(3000);
      if (!r || !(r[0] === 0x7f && r[2] === 0x78)) return r;
    }
  };
  const r = await read();
  assert.ok(r, 'the answer after 0x78 must not be lost');
  assert.equal(text(r.subarray(3)), 'DV6T-14C023-BA');
  assert.ok(notes.some(n => /more time/.test(n)));
  assert.ok(chip.commands.filter(c => /22F188/.test(c)).some(c => !/r:1/.test(c)),
    'the service is known to be slow now, so it stops using r:1');

  // And it stays on the listening path, where nothing can be lost.
  ecus.BCM.waits = {};
  const r2 = await read();
  assert.equal(text(r2.subarray(3)), 'DV6T-14C023-BA');
  await s.stop();
});

test('STN keeps listening through 0x78 on a write and stops with one space', async () => {
  const { port, ecus, chip } = stnRig({
    ecus: { BCM: { txid: 0x726, rxid: 0x72e, writable: ['DE10'], pending: { 0x2e: 3 } } },
  });
  const s = new StnSerial(port, () => {});
  await s.probe();
  await s.configure('HS-CAN', 0x726, 0x72e);
  const t = new StnIsoTp(s);
  await t.send(b('1003'));
  await t.recv(1000);
  await t.send(b('2E DE10 AABB'));
  for (let i = 0; i < 3; i++) assert.equal(hex(await t.recv(3000)), '7F2E78');
  assert.equal(hex(await t.recv(3000)), '6EDE10');
  assert.equal(hex(ecus.BCM.dids.DE10), 'AABB');
  assert.ok(chip.commands.some(c => /2EDE10AABB/.test(c) && !/r:1/.test(c)), 'writes listen through 0x78');
  await s.stop();
});

test('STN: a silent module times out and the next request still works', async () => {
  const { port, ecus } = stnRig({
    ecus: { BCM: { txid: 0x726, rxid: 0x72e, dids: { F188: 'OK' }, drop: [0x19] } },
  });
  const s = new StnSerial(port, () => {});
  await s.probe();
  await s.configure('HS-CAN', 0x726, 0x72e);
  const t = new StnIsoTp(s);
  await t.send(b('1902FF'));
  assert.equal(await t.recv(150), undefined, 'timeout returns undefined, never null');
  await t.send(b('22F188'));
  assert.equal(text((await t.recv(1000)).subarray(3)), 'OK');
  assert.ok(ecus.BCM.log.length >= 2);
  await s.stop();
});

test('STN switches module and bus without reopening the port', async () => {
  const hs = new MockBus({ bitrate: 0 });
  const ms = new MockBus({ bitrate: 0, name: 'MS-CAN' });
  const bcm = new MockEcu({ txid: 0x726, rxid: 0x72e, dids: { F188: 'BCM' }, requireUnlock: [] }).attach(hs);
  const hcm = new MockEcu({ txid: 0x734, rxid: 0x73c, dids: { F188: 'HCM' }, requireUnlock: [] }).attach(hs);
  const ipc = new MockEcu({ txid: 0x720, rxid: 0x728, dids: { F188: 'IPC' }, requireUnlock: [] }).attach(ms);
  // One chip, two buses: the relay is simulated by moving the chip's sink.
  const chip = new FakeStn({ bus: hs }).attach();
  const port = new FakeSerialPort(chip);
  const s = new StnSerial(port, () => {});
  await s.probe();
  const opens = [];
  const origOpen = port.open.bind(port);
  port.open = o => { opens.push(o); return origOpen(o); };

  const ask = async (bus, tx, rx) => {
    if (bus === 'MS-CAN' && chip.bus !== ms) { chip.detach(); chip.bus = ms; chip.attach(); }
    if (bus === 'HS-CAN' && chip.bus !== hs) { chip.detach(); chip.bus = hs; chip.attach(); }
    await s.configure(bus, tx, rx);
    const t = new StnIsoTp(s);
    await t.send(b('22F188'));
    return text((await t.recv(1000)).subarray(3));
  };
  assert.equal(await ask('HS-CAN', 0x726, 0x72e), 'BCM');
  assert.equal(await ask('HS-CAN', 0x734, 0x73c), 'HCM');
  assert.equal(chip.tx, 0x734);
  assert.equal(await ask('MS-CAN', 0x720, 0x728), 'IPC');
  assert.equal(chip.proto, 'STP53');
  assert.equal(await ask('HS-CAN', 0x726, 0x72e), 'BCM');
  assert.equal(chip.proto, 'STP33');
  assert.equal(opens.length, 0, 'no reopen while switching');
  assert.ok(bcm.log.length && hcm.log.length && ipc.log.length);
  await s.stop();
});

test('STN: unplug mid-transfer settles and reports the loss once', async () => {
  const { port, chip } = stnRig({ ecus: { BCM: { txid: 0x726, rxid: 0x72e, drop: [0x22] } } });
  let lost = 0;
  const s = new StnSerial(port, () => {});
  s.onLost = () => lost++;
  await s.probe();
  await s.configure('HS-CAN', 0x726, 0x72e);
  const t = new StnIsoTp(s);
  await t.send(b('22F188'));
  port.unplug();
  assert.equal(await t.recv(500), undefined);
  assert.equal(lost, 1);
  await assert.rejects(() => t.send(b('22F188')), /ECOMM/);
  assert.equal(lost, 1, 'onLost fires exactly once');
  assert.ok(chip.commands.length > 0);
  await s.close();
});

// --------------------------------------------------------------------------
// Adapters
// --------------------------------------------------------------------------
test('StnAdapter offers HS and MS only, and refuses what it cannot reach', async () => {
  const { port } = stnRig({ ecus: { BCM: { txid: 0x726, rxid: 0x72e, dids: { F188: 'BCM' } } } });
  const a = await new StnAdapter(port).open();
  assert.deepEqual(a.buses, ['HS-CAN', 'MS-CAN']);
  assert.equal(a.maxRequest, 2046);
  assert.match(a.name, /^STN/);
  const t = await a.isotp('HS-CAN', 0x726, 0x72e);
  await t.send(b('22F188'));
  assert.ok(await t.recv(1000));
  await assert.rejects(() => a.isotp('I-CAN', 0x725, 0x72d), /cannot reach I-CAN/);
  await a.close();
});

test('busOverride routes every module to the one bus that is wired up', async () => {
  const { port } = stnRig({ ecus: { WACM: { txid: 0x725, rxid: 0x72d, dids: { F188: 'WACM' } } } });
  const a = await new StnAdapter(port, { busOverride: 'HS-CAN' }).open();
  const t = await a.isotp('I-CAN', 0x725, 0x72d);          // profile says I-CAN, bench says HS
  await t.send(b('22F188'));
  assert.equal(text((await t.recv(1000)).subarray(3)), 'WACM');
  await a.close();
});

test('gs_usb adapter starts only the channel in use and stops the shared one', async () => {
  const { buses } = benchFleet();
  const dev = new MockUsbDevice({ channels: { 0: buses['HS-CAN'], 1: buses['MS-CAN'], 2: buses['I-CAN'] } });
  const notes = [];
  const a = await new GsUsbAdapter(dev, { note: t => notes.push(t) }).open();
  assert.deepEqual(a.buses, ['HS-CAN', 'MS-CAN', 'I-CAN']);
  assert.equal(a.maxRequest, 4095);

  const hs = await a.isotp('HS-CAN', 0x726, 0x72e);
  assert.deepEqual([...a.can.started], [BUS_CHANNEL['HS-CAN']]);
  await hs.send(b('22F188'));
  assert.ok(await hs.recv(1000));

  const ms = await a.isotp('MS-CAN', 0x720, 0x728);        // its own controller: HS stays up
  assert.deepEqual([...a.can.started].sort(), [0, 1]);
  await ms.send(b('22F188'));
  assert.ok(await ms.recv(1000));

  const ic = await a.isotp('I-CAN', 0x725, 0x72d);         // shares a controller with HS
  assert.deepEqual([...a.can.started].sort(), [1, 2]);
  assert.ok(notes.some(n => /shares a controller/.test(n)));
  await ic.send(b('22F188'));
  assert.equal(text((await ic.recv(1000)).subarray(3)), 'NL1T-14G585-AA');

  await a.broadcast('MS-CAN', 0x7df, b('14FFFFFF'));       // raw CAN: the adapter adds the length byte
  await new Promise(r => setTimeout(r, 20));
  assert.ok(buses['MS-CAN'].log.some(([, id, h]) => id === 0x7df && h === '0414FFFFFF000000'));
  await assert.rejects(() => a.broadcast('MS-CAN', 0x7df, b('0011223344556677')), /1 to 7 bytes/);

  const hs2 = await a.isotp('HS-CAN', 0x726, 0x72e);       // back again: I-CAN goes down
  assert.deepEqual([...a.can.started].sort(), [0, 1]);
  await hs2.send(b('22F188'));
  assert.ok(await hs2.recv(1000));
  await a.close();
  assert.equal(a.can.started.size, 0);
});

test('a single-channel gs_usb adapter offers one bus only', async () => {
  const { buses } = benchFleet();
  const dev = new MockUsbDevice({ channels: { 0: buses['HS-CAN'] } });
  const a = await new GsUsbAdapter(dev, { busOverride: 'HS-CAN' }).open();
  assert.deepEqual(a.buses, ['HS-CAN']);
  const t = await a.isotp('I-CAN', 0x725, 0x72d);          // overridden onto the only channel
  assert.ok(t);
  await a.close();
});

test('the mock adapter answers on all three buses and broadcasts', async () => {
  const fleet = benchFleet();
  const a = await new MockAdapter(fleet).open();
  assert.deepEqual(a.buses, ['HS-CAN', 'MS-CAN', 'I-CAN']);
  for (const [bus, tx, rx, want] of [
    ['HS-CAN', 0x726, 0x72e, 'DV6T-14C023-BA'],
    ['MS-CAN', 0x720, 0x728, 'GJ5T-14C026-AB'],
    ['I-CAN', 0x725, 0x72d, 'NL1T-14G585-AA'],
  ]) {
    const t = await a.isotp(bus, tx, rx);
    await t.send(b('22F188'));
    assert.equal(text((await t.recv(1000)).subarray(3)), want, bus);
    t.close();
  }
  await a.broadcast('HS-CAN', 0x7df, b('14FFFFFF'));
  await new Promise(r => setTimeout(r, 20));
  assert.ok(fleet.buses['HS-CAN'].log.some(([, id, h]) => id === 0x7df && h === '0414FFFFFF000000'));
  await a.close();
});

test('the mock BCM keeps its 512-byte CCC across a write', async () => {
  const fleet = benchFleet();
  const a = await new MockAdapter(fleet).open();
  const t = await a.isotp('HS-CAN', 0x726, 0x72e);
  const ask = async h => { await t.send(b(h)); return await t.recv(2000); };
  assert.equal(hex(await ask('1003')).slice(0, 4), '5003');
  assert.equal(hex(await ask('2701')).slice(0, 4), '6701');
  // The module expects the real Ford key for its ecu_db secret.
  const key = fordKey(fleet.ecus.BCM.seed, '16C0BF803D');
  assert.equal(hex(await ask('2702' + hex(key))), '6702');
  assert.equal(hex(await ask('35 00 44 00008000 00000200')).slice(0, 2), '75');
  let image = [];
  for (let bc = 1; image.length < 512; bc++) {
    const r = await ask('36' + bc.toString(16).padStart(2, '0'));
    image = image.concat([...r.subarray(2)]);
  }
  assert.equal(hex(await ask('37')), '77');
  assert.equal(image.length, 512);
  assert.equal(text(Uint8Array.from(image.slice(0, 8))), 'MOCK-CCC');
  t.close();
  await a.close();
});
