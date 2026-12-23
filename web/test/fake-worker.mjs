// Fake worker for the UI tests: implements the page<->worker contract
// (.hermes/plans/web-contract.md) with canned data and realistic delays, so the
// page can be driven without hardware, Pyodide or the other workers' files.
//
// Every part number, VIN and serial in here is invented.
//
// It behaves like an ELS27 on a bench: the mock adapter reports HS-CAN and
// MS-CAN only, so the two I-CAN modules are out of reach until a bus wiring
// override is set. That is the state the page has to explain, so it is the
// default here.
//
// Query parameters (append to the ?worker= path):
//   fast=1      no delays at all, for tests that only check wiring
//   slow=1      ten times the delays, to watch progress by eye
//   silent=1    never post "ready", to exercise the page's startup watchdog
//
// Test-only ops, which the page never sends: `__lost`, `__crash`, `__flood`.

const P = new URL(self.location.href).searchParams;
const SCALE = P.has('fast') ? 0 : P.has('slow') ? 10 : 1;

const sleep = ms => new Promise(r => setTimeout(r, Math.round(ms * SCALE)));
const post = m => postMessage(m);
const hexOf = s => [...s].map(c => c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')).join('');
const pad = (s, n) => hexOf(s) + '00'.repeat(Math.max(0, n - s.length));
const h2 = n => n.toString(16).toUpperCase().padStart(2, '0');
const h4 = n => n.toString(16).toUpperCase().padStart(4, '0');
const h3 = n => n.toString(16).toUpperCase().padStart(3, '0');
const clock = () => new Date().toTimeString().slice(0, 8);

class Cancelled extends Error {}

let cancelFlag = false;
let connected = null;
let defsOpen = false;
const FAIL_DEFS = new URL(import.meta.url).searchParams.has('nodefs');

function checkStop() {
  if (cancelFlag) throw new Cancelled('stopped');
}

// ---------------------------------------------------------------- data

const MODULES = [
  { txid: 0x706, rxid: 0x70e, name: 'IPMA (front camera)', short: 'IPMA', bus: 'HS-CAN', hasSbl: true },
  { txid: 0x716, rxid: 0x71e, name: 'GWM', short: 'GWM', bus: 'HS-CAN', hasSbl: true },
  { txid: 0x720, rxid: 0x728, name: 'IPC (instrument cluster)', short: 'IPC', bus: 'MS-CAN', hasSbl: true },
  { txid: 0x725, rxid: 0x72d, name: 'WACM (wireless accessory charging)', short: 'WACM', bus: 'I-CAN', hasSbl: true },
  { txid: 0x726, rxid: 0x72e, name: 'BCM (body control)', short: 'BCM', bus: 'HS-CAN', hasSbl: true },
  { txid: 0x727, rxid: 0x72f, name: 'ACM (audio)', short: 'ACM', bus: 'MS-CAN', hasSbl: true },
  { txid: 0x730, rxid: 0x738, name: 'PSCM (electric power steering)', short: 'PSCM', bus: 'HS-CAN', hasSbl: true },
  { txid: 0x733, rxid: 0x73b, name: 'DEATC / HVAC', short: 'DEATC', bus: 'MS-CAN', hasSbl: false },
  { txid: 0x734, rxid: 0x73c, name: 'HCM (headlamp control module)', short: 'HCM', bus: 'HS-CAN', hasSbl: false },
  { txid: 0x737, rxid: 0x73f, name: 'RCM (restraints)', short: 'RCM', bus: 'HS-CAN', hasSbl: false },
  { txid: 0x754, rxid: 0x75c, name: 'TCU (telematics control unit)', short: 'TCU', bus: 'I-CAN', hasSbl: false },
  { txid: 0x760, rxid: 0x768, name: 'ABS', short: 'ABS', bus: 'HS-CAN', hasSbl: true },
  { txid: 0x764, rxid: 0x76c, name: 'CCM (cruise control module / ESR radar)', short: 'CCM', bus: 'HS-CAN', hasSbl: false },
  { txid: 0x797, rxid: 0x79f, name: 'SASM (steering column / steering-wheel module)', short: 'SASM', bus: 'HS-CAN', hasSbl: false },
  { txid: 0x7a5, rxid: 0x7ad, name: 'FCDIM / FDIM (display)', short: 'FCDIM', bus: 'MS-CAN', hasSbl: false },
  { txid: 0x7a7, rxid: 0x7af, name: 'FCIM (front controls / Mini EFP)', short: 'FCIM', bus: 'MS-CAN', hasSbl: false },
  { txid: 0x7d0, rxid: 0x7d8, name: 'APIM', short: 'APIM', bus: 'HS-CAN', hasSbl: true },
  { txid: 0x7e0, rxid: 0x7e8, name: 'PCM (engine)', short: 'PCM', bus: 'HS-CAN', hasSbl: true },
  { txid: 0x7e1, rxid: 0x7e9, name: 'TCM (transmission)', short: 'TCM', bus: 'HS-CAN', hasSbl: true },
].sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));

const VIN = 'WMOCK0VIN00000042';

// Invented identity data. "silent" modules never answer; APIM answers ident but
// refuses every other read, which is the "module refuses" state the page shows.
const IDENT = {
  0x726: { F111: 'MK1T-14F094-AA', F188: 'MK1T-14C204-AC', F110: 'MK1T-14C204-AC', F113: 'MK1T-10849-AB', F124: 'MK1T-14C088-AA', F190: VIN, F18C: 'MKAK074768', definition: 'Mock C1MCA BCM 2015 (verify)' },
  0x720: { F111: 'MK1T-14F097-AB', F188: 'MK1T-14C026-AK', F110: 'MK1T-14C026-AK', F113: 'MK1T-10849-AK', F124: 'MK1T-14C088-AH', F190: VIN, F18C: 'MKAK074769', definition: 'Mock IPC 4.2in (verify)' },
  0x730: { F111: 'MK1T-14F099-AA', F188: 'MK1T-14D003-AD', F110: 'MK1T-14D003-AD', F113: 'MK1T-3F879-AC', F124: null, F190: VIN, F18C: 'MKAK074770', definition: 'Mock PSCM EPAS' },
  0x7e0: { F111: 'MK1T-14F100-AB', F188: 'MK1T-14C204-BB', F110: 'MK1T-14C204-BB', F113: 'MK1T-12A650-ARA', F124: 'MK1T-14C374-AA', F190: VIN, F18C: 'MKAK074771', definition: 'Mock PCM 1.6 EcoBoost' },
  0x7d0: { F111: 'MK1T-14F101-AC', F188: 'MK1T-14G371-AF', F110: 'MK1T-14G371-AF', F113: null, F124: null, F190: VIN, F18C: 'MKAK074772', definition: null },
  0x727: { F111: 'MK1T-14F102-AA', F188: 'MK1T-18C808-AG', F110: 'MK1T-18C808-AG', F113: 'MK1T-18C815-AB', F124: null, F190: VIN, F18C: 'MKAK074773', definition: 'Mock ACM Sony' },
  0x725: { F111: 'MK1T-14F103-AA', F188: 'MK1T-14G588-AA', F110: 'MK1T-14G588-AA', F113: 'MK1T-19G490-AB', F124: 'MK1T-14C088-AC', F190: VIN, F18C: 'MKAK074774', definition: 'Mock WACM' },
  0x760: { F111: 'MK1T-14F104-AA', F188: 'MK1T-2C219-AE', F110: 'MK1T-2C219-AE', F113: 'MK1T-2C405-AD', F124: null, F190: VIN, F18C: 'MKAK074775', definition: 'Mock ABS' },
  0x716: { F111: 'MK1T-14F105-AA', F188: 'MK1T-14G229-AB', F110: 'MK1T-14G229-AB', F113: null, F124: null, F190: VIN, F18C: 'MKAK074776', definition: 'Mock GWM' },
};
const SILENT = new Set([0x706, 0x733, 0x734, 0x737, 0x754, 0x764, 0x797, 0x7a5, 0x7a7, 0x7e1]);
const REFUSES = new Set([0x7d0]);      // answers ident, then NRC 33 on everything else

const DID_NAMES = {
  0xf188: 'Vehicle manufacturer ECU software number',
  0xf111: 'ECU core assembly number',
  0xf113: 'ECU delivery assembly number',
  0xf190: 'VIN',
  0xde00: 'Charger enable',
  0xde01: 'Charger timeout, minutes',
  0xde02: 'Coil current limit',
  0xde03: 'Phone detect threshold',
  0xde04: 'Build date',
};

// Writable mock DID store, per module.
const STORE = {
  0x726: { 0xde00: '01', 0xde01: '0005', 0xde02: '0320', 0xde03: '7F', 0xde04: '20261223' },
  0x725: { 0xde00: '01', 0xde01: '000A', 0xde02: '02BC', 0xde03: '64', 0xde04: '20260711' },
};
// Writing to this DID is accepted but reads back unchanged: the mismatch path.
const LIES = 0xde03;

const DTCS = {};

// Shapes follow the contract's dtc_read result; `actual` is the desktop's
// dtc_is_actual (confirmed or failed this cycle).
DTCS[0x726] = [
  dtc(0xb10a49, 'B10A4-9', 0x2f, true, 'Driver Door Ajar Switch: Bus Signal / Message Failure'),
  dtc(0xb1d23e, 'B1D23-14', 0x08, false, 'Interior Lamp Circuit: Circuit Short To Ground Or Open'),
  dtc(0x940362, 'U0140-98', 0x2f, true, 'Lost Communication With Body Control Module: Component Or System Over Temperature'),
  dtc(0xc10a87, 'C10A8-7', 0x09, false, 'Steering Angle Sensor: Actuator Stuck'),
];
DTCS[0x720] = [
  dtc(0x910055, 'U1000-55', 0x2f, true, 'SCP (J1850) Invalid or Missing Data'),
  dtc(0xb1a2614, 'B1A26-14', 0x2f, true, 'Dimming Backlight Circuit: Circuit Short To Ground Or Open'),
];
DTCS[0x7e0] = [
  dtc(0x030000, 'P0300-00', 0x2f, true, 'Random/Multiple Cylinder Misfire Detected'),
  dtc(0x042000, 'P0420-00', 0x08, false, 'Catalyst System Efficiency Below Threshold (Bank 1)'),
  dtc(0x013100, 'P0131-00', 0x2f, true, 'O2 Sensor Circuit Low Voltage (Bank 1, Sensor 1)'),
];
DTCS[0x730] = [];

function dtc(raw, code, status, actual, text) {
  return {
    raw,
    code,
    status,
    statusText: statusText(status),
    actual,
    text,
  };
}

function statusText(st) {
  const names = ['testFailed', 'testFailedThisCycle', 'pending', 'confirmed',
    'testNotCompletedSinceClear', 'testFailedSinceClear', 'testNotCompletedThisCycle', 'warningIndicator'];
  return names.filter((_, i) => st & (1 << i)).join('|') || 'none';
}

// ---------------------------------------------------------------- cfg data

const opErr = msg => Object.assign(new Error(msg), { code: 'op' });
const bytesOfHex = h => (String(h).match(/../g) ?? []).map(x => parseInt(x, 16));
const asciiOf = h => bytesOfHex(h)
  .map(c => (c >= 0x20 && c < 0x7f ? String.fromCharCode(c) : '.')).join('');

/** Named configuration DIDs, then enough generated ones to reach 1522. */
const CFG_NAMED = [
  ['Wireless charging', ['Charger enable', 'Charger timeout min', 'Coil current limit']],
  ['Interior lighting', ['Ambient colour', 'Welcome lighting', 'Dimming curve']],
  ['Door and locks', ['Autolock speed', 'Double unlock', 'Relock timeout']],
  ['Lighting', ['Daytime running lamps', 'Follow-me-home', 'Cornering lamps']],
  ['Driver assist', ['Lane keeping aid', 'Traffic sign recognition', 'Collision warning gain']],
  ['Tyre pressure', ['TPMS present', 'Front target kPa', 'Rear target kPa']],
  ['Battery monitoring', ['BMS present', 'Charge balance point', 'Quiescent limit mA']],
];
const CFG_TOTAL = 1522;
const CFG_BASE = 0xde00;

const ON_OFF = [[0, 'disabled'], [1, 'enabled'], [2, 'automatic'], [3, 'not fitted']];

const cfgCache = new Map();

function cfgDef(defId) {
  const head = CFG_DEFS.find(d => d.head.id === defId);
  if (!head) throw opErr(`unknown definition ${defId}`);
  if (cfgCache.has(defId)) return cfgCache.get(defId);
  const dids = [];
  for (let n = 0; n < (head.head.didCount ?? CFG_TOTAL); n++) {
    const did = CFG_BASE + n;
    const group = CFG_NAMED[n % CFG_NAMED.length];
    const config = n % 3 !== 2;
    dids.push({
      did,
      name: n < CFG_NAMED.length * 3
        ? `${group[0]} — ${group[1][n % 3]}`
        : `${group[0]} parameter ${n}`,
      size: 4,
      type: config ? 'config' : 'data',
      writable: config,
      config,
      rd: '01',
      wr: config ? '03' : null,
      wrSec: config ? '27 01' : null,
      fields: [
        { i: 0, name: `${group[1][0]}`, type: 'list', position: '0.0-0.1', units: null, editable: config, enum: ON_OFF, desc: 'how the feature behaves', byte: 0, shift: 0, bits: 2 },
        { i: 1, name: `${group[1][1]}`, type: 'number', position: '1', units: 'counts', editable: config, enum: null, desc: 'raw calibration value', byte: 1, shift: 0, bits: 8 },
        { i: 2, name: `${group[1][2]}`, type: 'number', position: '2', units: null, editable: config, enum: null, desc: '', byte: 2, shift: 0, bits: 8 },
      ],
    });
  }
  const out = { dids, byDid: new Map(dids.map(d => [d.did, d])) };
  cfgCache.set(defId, out);
  return out;
}

const CFG_DEFS = [
  {
    head: {
      id: 'bcm-14c204-ac', label: 'BCM C1MCA 2015 (MK1T-14C204-AC)', spec: '14C204',
      model: 'C1MCA', year: 2015, didCount: CFG_TOTAL, configCount: Math.round(CFG_TOTAL * 2 / 3),
    },
  },
  {
    head: {
      id: 'bcm-14c204-ab', label: 'BCM C1MCA 2013 (MK1T-14C204-AB)', spec: '14C204',
      model: 'C1MCA', year: 2013, didCount: 48, configCount: 32,
    },
  },
  {
    head: {
      id: 'ipc-14c026-ak', label: 'IPC 4.2in (MK1T-14C026-AK)', spec: '14C026',
      model: 'C1MCA', year: 2015, didCount: 24, configCount: 16,
    },
  },
];

/** Live values. Most DIDs answer; a few are there to exercise the error paths. */
const CFG_VALUES = {};
for (let n = 0; n < CFG_TOTAL; n++) {
  if (n % 7 === 6) continue;                         // these answer NRC 31
  CFG_VALUES[CFG_BASE + n] = `${h2(n % 4)}${h2((n * 7) % 256)}${h2((n * 13) % 256)}00`;
}
const CFG_REFUSED = new Set([CFG_BASE + 16]);        // NRC 33 on read
const CFG_WRITE_REFUSED = new Set([CFG_BASE + 5]);   // NRC 31 on write
const CFG_LIES = new Set([CFG_BASE + 8]);            // write accepted, value unchanged

const fieldRaw = (hex, f) => ((bytesOfHex(hex)[f.byte] ?? 0) >> f.shift) & ((1 << f.bits) - 1);

function setFieldRaw(hex, f, v) {
  const b = bytesOfHex(hex);
  const mask = (1 << f.bits) - 1;
  b[f.byte] = ((b[f.byte] ?? 0) & ~(mask << f.shift)) | ((v & mask) << f.shift);
  return b.map(h2).join('');
}

// ---------------------------------------------------------------- ccc data

const CCC_MODULES = new Set([0x726, 0x720]);
const F106_BASE = 0x1a0;
let CCC_FAULT = null;

const CCC_DEFS = [
  {
    id: 'ccf-c1mca-2015',
    label: 'CCF C1MCA 2015 build 14C204-AC',
    marker: 0x5a,
    blocks: [
      {
        no: 1, offset: 0x00, length: 11,
        fields: [
          { i: 0, name: 'Market', byte: 1, shift: 0, bits: 3, enum: [[0, 'Europe'], [1, 'North America'], [2, 'Asia'], [3, 'South America']], desc: 'market variant' },
          { i: 1, name: 'Steering side', byte: 1, shift: 3, bits: 1, enum: [[0, 'left'], [1, 'right']], desc: '' },
          { i: 2, name: 'Body style', byte: 2, shift: 0, bits: 4, enum: [[0, '5-door'], [1, '4-door'], [2, 'estate']], desc: '' },
        ],
      },
      {
        no: 2, offset: 0x20, length: 16,
        fields: [
          { i: 0, name: 'Daytime running lamps', byte: 0, shift: 0, bits: 2, enum: [[0, 'off'], [1, 'on'], [2, 'automatic']], desc: '' },
          { i: 1, name: 'Follow-me-home seconds', byte: 1, shift: 0, bits: 8, enum: null, desc: '0..60 s' },
          { i: 2, name: 'Cornering lamps', byte: 2, shift: 0, bits: 1, enum: [[0, 'not fitted'], [1, 'fitted']], desc: '' },
        ],
      },
      {
        no: 3, offset: 0x40, length: 16,
        fields: [
          { i: 0, name: 'Autolock speed km/h', byte: 0, shift: 0, bits: 8, enum: null, desc: '0 disables autolock' },
          { i: 1, name: 'Double unlock', byte: 1, shift: 0, bits: 1, enum: [[0, 'single press unlocks all'], [1, 'double press unlocks all']], desc: '' },
        ],
      },
      {
        no: 4, offset: F106_BASE, length: 32,
        fields: [
          { i: 0, name: 'Lane keeping aid', byte: 0, shift: 0, bits: 2, enum: [[0, 'not fitted'], [1, 'aid'], [2, 'alert'], [3, 'aid and alert']], desc: 'F106 area' },
          { i: 1, name: 'Traffic sign recognition', byte: 1, shift: 0, bits: 1, enum: [[0, 'off'], [1, 'on']], desc: 'F106 area' },
        ],
      },
    ],
  },
  { id: 'ccf-c1mca-2013', label: 'CCF C1MCA 2013 build 14C204-AB', marker: 0x4a, blocks: [] },
];

/** The module's 512-byte buffer, with a trailing checksum byte like the real one. */
function freshCcc() {
  const b = new Array(512).fill(0);
  b[0] = 0x5a;
  b[1] = 0x00;            // Europe, left-hand drive
  b[2] = 0x00;            // 5-door
  const vin = VIN;
  for (let i = 0; i < 17; i++) b[11 + i] = vin.charCodeAt(i);
  b[0x20] = 0x02;         // DRL automatic
  b[0x21] = 30;           // follow-me-home 30 s
  b[0x22] = 0x01;
  b[0x40] = 20;           // autolock at 20 km/h
  b[0x41] = 0x01;
  b[F106_BASE] = 0x00;    // no lane keeping aid
  b[F106_BASE + 1] = 0x00;
  b[0xfc] = 0x00;
  return cccFix(b);
}

function cccFix(b) {
  const arr = b.slice(0, 512);
  while (arr.length < 512) arr.push(0);
  let sum = 0;
  for (let i = 0; i < 511; i++) sum = (sum + arr[i]) & 0xff;
  arr[511] = (0x100 - sum) & 0xff;
  return arr.map(h2).join('');
}

function cccProblems(hex) {
  const b = bytesOfHex(hex);
  if (b.length !== 512) return [`length ${b.length} != 512`];
  let sum = 0;
  for (let i = 0; i < 512; i++) sum = (sum + b[i]) & 0xff;
  return sum === 0 ? [] : [`checksum byte 0x${h2(b[511])} is wrong (sum 0x${h2(sum)})`];
}

let CCC_IMAGE = null;
const cccImage = () => (CCC_IMAGE ??= freshCcc());

// ---------------------------------------------------------------- trace

function trace(dir, text, note) {
  post({ type: 'trace', line: `${clock()} ${dir} ${text}${note ? `   (${note})` : ''}` });
}

async function request(txid, reqHex, replyHex, ms = 16, note) {
  checkStop();
  trace('->', reqHex, note);
  await sleep(ms);
  checkStop();
  trace('<-', replyHex);
  return replyHex;
}

function nrc(code) {
  const names = { 0x11: 'serviceNotSupported', 0x13: 'incorrectMessageLength', 0x22: 'conditionsNotCorrect', 0x31: 'requestOutOfRange', 0x33: 'securityAccessDenied', 0x35: 'invalidKey', 0x7e: 'serviceNotSupportedInActiveSession', 0x7f: 'serviceNotSupportedInActiveSession' };
  return `NRC ${h2(code)} ${names[code] || 'unknown'}`;
}

// ---------------------------------------------------------------- ops

function needLink() {
  if (!connected) {
    const e = new Error('no adapter is open');
    e.code = 'adapter';
    throw e;
  }
}

function mod(args) {
  const txid = args?.module?.txid;
  const m = MODULES.find(x => x.txid === txid);
  return m ?? { txid, rxid: args?.module?.rxid ?? (txid | 8), name: `custom 0x${h3(txid ?? 0)}`, short: h3(txid ?? 0), bus: 'HS-CAN' };
}

async function identOf(txid, id) {
  const m = MODULES.find(x => x.txid === txid) ?? { txid, short: h3(txid) };
  await request(txid, '3E00', SILENT.has(txid) ? '<no response>' : '7E00', 20, 'wake 1/2');
  if (SILENT.has(txid)) {
    post({ type: 'log', text: `   ${(m.name ?? '').padEnd(34)}: no response`, level: 'info' });
    return null;
  }
  const d = IDENT[txid];
  const out = {};
  for (const key of ['F110', 'F111', 'F113', 'F188', 'F124', 'F190', 'F18C']) {
    const v = d?.[key] ?? null;
    const didHex = key.slice(0);
    await request(txid, `22${didHex}`, v === null ? nrc(0x31) : `62${didHex}${pad(v, 24)}`, 14, `22 ${key}`);
    out[key] = v;
  }
  post({ type: 'log', text: `   ${(m.name ?? '').padEnd(34)}: present`, level: 'info' });
  return out;
}

const OPS = {
  async connect(args) {
    await sleep(250);
    const kind = args.adapter;
    if (kind === 'stn' || kind === 'gsusb' || kind === 'mock') {
      connected = {
        adapter: kind,
        busOverride: args.busOverride ?? null,
      };
    } else {
      const e = new Error(`unknown adapter ${kind}`);
      e.code = 'op';
      throw e;
    }
    const buses = kind === 'gsusb' ? ['HS-CAN', 'MS-CAN', 'I-CAN'] : ['HS-CAN', 'MS-CAN'];
    const name = kind === 'gsusb' ? 'budgetcan gs_usb' : 'ELS27 v2.0 (mock)';
    const detail = kind === 'gsusb'
      ? 'channel 0, serial MOCK-GS-0001'
      : 'STN1170 firmware 5.10.1, serial MOCK-STN-0001, 500000 baud';
    post({ type: 'log', text: `adapter open: ${name}`, level: 'info' });
    return { name, detail, buses, maxRequest: kind === 'gsusb' ? 4095 : 2046 };
  },

  async wiring(args) {
    await sleep(20);
    connected.busOverride = args.busOverride ?? null;
    return { busOverride: connected.busOverride };
  },

  async disconnect() {
    await sleep(80);
    connected = null;
    post({ type: 'log', text: 'adapter released', level: 'info' });
    return {};
  },

  async defs_load() {
    const total = 19_412_480;
    for (let done = 0; done <= total; done += total / 8) {
      checkStop();
      post({ type: 'event', id: currentId, data: { kind: 'download', done: Math.min(done, total), total } });
      await sleep(60);
    }
    if (FAIL_DEFS) throw Object.assign(new Error('defs.sqlite.gz: HTTP 404'), { code: 'internal' });
    defsOpen = true;
    post({ type: 'log', text: 'definitions opened: mock build 2026-12-01', level: 'info' });
    return { bytes: total, cached: false };
  },

  async vbf_get(args) {
    const pn = String(args.pn).toUpperCase();
    for (let i = 1; i <= 4; i++) {
      checkStop();
      post({ type: 'event', id: currentId, data: { kind: 'download', done: i * 4000, total: 16000 } });
      await sleep(40);
    }
    if (pn.startsWith('XX')) throw Object.assign(new Error(`${pn}: the download service does not have this part number`), { code: 'op' });
    if (pn.startsWith('BIG')) return { pn, large: true, size: 90 * 1048576, href: `ids/fdrs/${pn}_1.VBF` };
    return { pn, bytes: new Uint8Array(16000).fill(7), source: 'IDS',
      info: { part: pn, type: 'EXE', ecu: 0x730, call: null, blocks: 2, payload: 15000 } };
  },

  async modules() {
    return { modules: MODULES.map(m => ({ ...m })) };
  },

  async ident(args) {
    needLink();
    const m = mod(args);
    const dids = await identOf(m.txid);
    if (args.full) {
      const info = Object.entries(dids ?? {}).map(([did, value]) => (
        { did, label: `Label ${did}`, value, error: value ? null : '7F 22 31 requestOutOfRange' }));
      return { present: dids !== null, dids: dids ?? {}, info, definition: null };
    }
    return { present: dids !== null, dids: dids ?? {} };
  },

  async scan(args) {
    needLink();
    let present = 0;
    let stopped = false;
    for (const txid of args.txids) {
      if (cancelFlag) { stopped = true; break; }
      let dids = null;
      try {
        dids = await identOf(txid);
      } catch (e) {
        if (e instanceof Cancelled) { stopped = true; break; }
        throw e;
      }
      if (dids) present++;
      post({
        type: 'event',
        id: currentId,
        data: {
          kind: 'scan',
          txid,
          present: dids !== null,
          dids: dids ?? {},
          definition: dids ? (IDENT[txid]?.definition ?? null) : null,
        },
      });
    }
    return { present, total: args.txids.length, stopped };
  },

  async dtc_read(args) {
    needLink();
    const m = mod(args);
    await request(m.txid, '3E00', SILENT.has(m.txid) ? '<no response>' : '7E00', 20, 'wake 1/8');
    if (SILENT.has(m.txid)) {
      const e = new Error('no valid 19 02 response (module silent or refused)');
      e.code = 'op';
      throw e;
    }
    if (REFUSES.has(m.txid)) {
      await request(m.txid, `1902${h2(args.mask)}`, nrc(0x33), 30, '19 02');
      const e = new Error('19 02 refused: NRC 33 securityAccessDenied. Unlock the module first.');
      e.code = 'op';
      throw e;
    }
    const list = DTCS[m.txid] ?? [];
    const body = list.map(d => d.raw.toString(16).toUpperCase().padStart(6, '0') + h2(d.status)).join('');
    await request(m.txid, `1902${h2(args.mask)}`, `5902FF${body}`, 120, '19 02');
    return { avail: 0xff, dtcs: list.map(d => ({ ...d, text: defsOpen ? d.text : null })) };
  },

  async dtc_scan(args) {
    needLink();
    let stopped = false;
    for (const txid of args.txids) {
      if (cancelFlag) { stopped = true; break; }
      const m = MODULES.find(x => x.txid === txid);
      try {
        await request(txid, '3E00', SILENT.has(txid) ? '<no response>' : '7E00', 20, 'wake 1/2');
      } catch (e) {
        if (e instanceof Cancelled) { stopped = true; break; }
        throw e;
      }
      if (SILENT.has(txid)) {
        post({ type: 'event', id: currentId, data: { kind: 'dtc', txid, short: m?.short, dtcs: null, error: 'silent' } });
        continue;
      }
      if (REFUSES.has(txid)) {
        post({ type: 'event', id: currentId, data: { kind: 'dtc', txid, short: m?.short, dtcs: null, error: 'NRC 33 securityAccessDenied' } });
        continue;
      }
      const list = (DTCS[txid] ?? []).map(d => ({ ...d, text: defsOpen ? d.text : null }));
      await sleep(60);
      post({ type: 'event', id: currentId, data: { kind: 'dtc', txid, short: m?.short, dtcs: list, error: null } });
    }
    return { total: args.txids.length, stopped };
  },

  async dtc_clear(args) {
    needLink();
    const m = mod(args);
    await request(m.txid, '3E00', '7E00', 20, 'wake 1/8');
    if (SILENT.has(m.txid)) {
      await request(m.txid, '14FFFFFF', '<no response>', 60, '14 FFFFFF');
      return { ok: false, reply: 'no response' };
    }
    await request(m.txid, '14FFFFFF', '54', 300, '14 FFFFFF');
    for (const d of DTCS[m.txid] ?? []) { d.status = 0x10; d.actual = false; d.statusText = statusText(0x10); }
    return { ok: true, reply: '54' };
  },

  async dtc_clear_all(args) {
    needLink();
    const sent = [];
    for (const b of args.buses) {
      for (let i = 0; i < 5; i++) {
        trace('->', '7DF 0414FFFFFF', `${b} broadcast ${i + 1}/5`);
        await sleep(30);
      }
      sent.push(b);
    }
    for (const list of Object.values(DTCS)) {
      for (const d of list) { d.status = 0x10; d.actual = false; d.statusText = statusText(0x10); }
    }
    return { sent };
  },

  async did_read(args) {
    needLink();
    const m = mod(args);
    await prepare(m, args);
    let ok = 0;
    for (const did of args.dids) {
      const ev = await readOne(m, did);
      if (ev.hex) ok++;
      post({ type: 'event', id: currentId, data: ev });
    }
    return { ok, total: args.dids.length };
  },

  async did_write(args) {
    needLink();
    const m = mod(args);
    const before = valueOf(m, args.did);
    await prepare(m, args);
    const reply = await request(m.txid, `2E${h4(args.did)}${args.hex}`,
      REFUSES.has(m.txid) ? nrc(0x33) : `6E${h4(args.did)}`, 200, `2E ${h4(args.did)}`);
    if (reply.startsWith('NRC')) return { ok: false, reply, before, after: before, match: false };
    if (args.did !== LIES) {
      (STORE[m.txid] ??= {})[args.did] = args.hex;
    }
    const after = valueOf(m, args.did);
    await request(m.txid, `22${h4(args.did)}`, `62${h4(args.did)}${after}`, 20, `22 ${h4(args.did)}`);
    return { ok: true, reply: `6E${h4(args.did)}`, before, after, match: after === args.hex };
  },

  async did_poll(args) {
    needLink();
    const m = mod(args);
    await prepare(m, args);
    const last = new Map();
    let rounds = 0;
    let reached = false;
    let stopped = false;
    while (!cancelFlag) {
      rounds++;
      let first = null;
      for (const did of args.dids) {
        let ev;
        try {
          ev = await readOne(m, did, rounds);
        } catch (e) {
          if (e instanceof Cancelled) { stopped = true; break; }
          throw e;
        }
        if (first === null) first = ev.hex;
        const key = ev.hex ?? ev.error;
        if (!args.changes || last.get(did) !== key) post({ type: 'event', id: currentId, data: ev });
        last.set(did, key);
      }
      if (stopped) break;
      if (args.until && first && first.startsWith(args.until)) { reached = true; break; }
      await sleep((args.interval ?? 1) * 1000);
    }
    if (cancelFlag) stopped = true;
    post({ type: 'log', text: '   poll stopped', level: 'info' });
    return { rounds, stopped, reached };
  },

  async reset(args) {
    needLink();
    const m = mod(args);
    await request(m.txid, `11${h2(args.mode ?? 1)}`, `51${h2(args.mode ?? 1)}`, 400, `11 ${h2(args.mode ?? 1)}`);
    return { ok: true };
  },

  // ================= configuration (tranche B) =========================

  cfg_candidates(args) {
    const f110 = args.f110 ?? null;
    const out = CFG_DEFS.map(d => ({
      ...d.head,
      match: f110 && d.head.spec && f110.includes(d.head.spec)
        ? `exact F110 match (${d.head.spec})`
        : `spec guess from ${args.model || 'the module type'}`,
    }));
    return { definitions: out };
  },

  cfg_search(args) {
    const q = String(args.text ?? '').toLowerCase();
    return {
      definitions: CFG_DEFS
        .filter(d => !q || `${d.head.label} ${d.head.spec} ${d.head.model}`.toLowerCase().includes(q))
        .map(d => ({ ...d.head, match: `search "${args.text}"` })),
    };
  },

  cfg_load(args) {
    const d = cfgDef(args.defId);
    return { dids: d.dids };
  },

  cfg_decode(args) {
    const d = cfgDef(args.defId);
    const out = {};
    for (const [k, hex] of Object.entries(args.values ?? {})) {
      const row = d.byDid.get(parseInt(k, 16));
      if (!row) continue;
      out[k.toUpperCase()] = (row.fields ?? []).map(f => {
        const raw = fieldRaw(hex, f);
        const label = f.enum?.find(([v]) => v === raw)?.[1];
        return { i: f.i, raw, display: label ?? (f.type === 'text' ? asciiOf(hex) : String(raw)) };
      });
    }
    return out;
  },

  cfg_encode(args) {
    const d = cfgDef(args.defId);
    const row = d.byDid.get(args.did);
    if (!row) throw opErr(`not in this definition: ${h4(args.did)}`);
    const f = (row.fields ?? []).find(x => x.i === args.field);
    if (!f) throw opErr(`field ${args.field} is not in DID ${h4(args.did)}`);
    if (args.form === 'raw') {
      const max = (1 << f.bits) - 1;
      const v = Number(args.value);
      if (!Number.isInteger(v) || v < 0 || v > max) {
        throw opErr(`${f.name}: ${args.value} does not fit ${f.bits} bit(s) (0..${max})`);
      }
      return { hex: setFieldRaw(args.hex, f, v) };
    }
    if (args.form === 'text') {
      const t = String(args.value);
      const hx = hexOf(t).slice(0, args.hex.length).padEnd(args.hex.length, '0');
      return { hex: hx };
    }
    throw opErr(`form: '${args.form}'; expected raw, text or hex`);
  },

  async cfg_read(args) {
    needLink();
    const m = mod(args);
    const d = cfgDef(args.defId);
    await prepare(m, { session: args.session === 'auto' ? 3 : args.session, level: null });
    const values = {};
    let ok = 0;
    let stopped = false;
    for (const did of args.dids) {
      if (cancelFlag) { stopped = true; break; }
      const row = d.byDid.get(did);
      let hex = CFG_VALUES[did] ?? null;
      let error = null;
      if (CFG_REFUSED.has(did)) {
        hex = null;
        error = 'NRC 33 securityAccessDenied';
        await request(m.txid, `22${h4(did)}`, nrc(0x33), 10, `22 ${h4(did)}`);
      } else if (hex === null) {
        error = 'NRC 31 requestOutOfRange';
        await request(m.txid, `22${h4(did)}`, nrc(0x31), 10, `22 ${h4(did)}`);
      } else {
        await request(m.txid, `22${h4(did)}`, `62${h4(did)}${hex}`, 10, `22 ${h4(did)}`);
        ok++;
        values[h4(did)] = hex;
      }
      post({ type: 'event', id: currentId, data: { kind: 'cfg', did, hex, error } });
      if (!row) continue;
    }
    return { ok, total: args.dids.length, ident: IDENT[m.txid]?.F111 ?? null, stopped, values };
  },

  cfg_plan(args) {
    const orig = args.orig ?? {};
    const cur = args.cur ?? {};
    const changed = Object.entries(cur).filter(([k, v]) => orig[k] !== v);
    if (!changed.length) throw opErr('nothing changed');
    const d = cfgDef(args.defId);
    const s = args.session === 'auto' ? 3 : args.session;
    const lv = args.level === 'auto' ? 1 : args.level;
    const warnings = [];
    for (const [k, v] of changed) {
      const row = d.byDid.get(parseInt(k, 16));
      if (row?.size && v.length / 2 !== row.size) {
        warnings.push(`DID ${k}: length ${v.length / 2} ≠ definition ${row.size}`);
      }
    }
    return {
      groups: [{
        session: s, level: lv,
        items: changed.map(([k, v]) => ({ did: parseInt(k, 16), old: orig[k] ?? null, new: v })),
      }],
      warnings,
    };
  },

  async cfg_write(args) {
    needLink();
    const m = mod(args);
    const failed = [];
    for (const g of args.plan.groups) {
      await prepare(m, { session: g.session, level: g.level });
      for (const it of g.items) {
        checkStop();
        const refused = CFG_WRITE_REFUSED.has(it.did);
        const reply = await request(m.txid, `2E${h4(it.did)}${it.new}`,
          refused ? nrc(0x31) : `6E${h4(it.did)}`, 60, `2E ${h4(it.did)}`);
        let readback = CFG_VALUES[it.did] ?? null;
        if (!refused) {
          // One DID takes the write but keeps its old value: the mismatch path.
          if (!CFG_LIES.has(it.did)) CFG_VALUES[it.did] = it.new;
          readback = CFG_VALUES[it.did];
          await request(m.txid, `22${h4(it.did)}`, `62${h4(it.did)}${readback}`, 10, `22 ${h4(it.did)}`);
        }
        const ok = !refused;
        const match = ok && readback === it.new;
        if (!ok || !match) failed.push(h4(it.did));
        post({
          type: 'event',
          id: currentId,
          data: { kind: 'cfgw', did: it.did, ok, reply, readback, match },
        });
      }
    }
    return { ok: failed.length === 0, failed };
  },

  xml_direct_save(args) {
    const rows = Object.entries(args.values ?? {})
      .map(([k, v]) => `  <DID id="${k}">${v}</DID>`).join('\n');
    return {
      text: `<?xml version="1.0" encoding="utf-8"?>\n<DirectConfiguration ecu="${args.short ?? ''}"`
        + ` vin="${args.vin ?? ''}" model="${args.model ?? ''}" year="${args.year ?? ''}">\n`
        + `${rows}\n</DirectConfiguration>\n`,
    };
  },

  xml_direct_load(args) {
    const text = String(args.text ?? '');
    const values = {};
    for (const m2 of text.matchAll(/<DID id="([0-9A-Fa-f]{4})">([0-9A-Fa-f]*)<\/DID>/g)) {
      values[m2[1].toUpperCase()] = m2[2].toUpperCase();
    }
    if (!Object.keys(values).length) throw opErr('no <DID> elements in that file');
    const attrs = {};
    for (const a of ['ecu', 'vin', 'model', 'year']) {
      const mm = text.match(new RegExp(`${a}="([^"]*)"`));
      if (mm) attrs[a] = mm[1];
    }
    return { attrs, values };
  },

  // ================= central configuration =============================

  async ccc_locate(args) {
    needLink();
    const m = mod(args);
    if (!CCC_MODULES.has(m.txid)) {
      throw opErr(`no central configuration is known for ${m.name}`);
    }
    await request(m.txid, '22F111', `62F111${pad(IDENT[m.txid]?.F111 ?? 'MK1T-14F094-AA', 24)}`,
      20, '22 F111');
    return {
      addr: 0x8000,
      hw: IDENT[m.txid]?.F111 ?? null,
      eraseLen: 0x4000,
      sbl: { name: `SBL_${m.short}_mock.vbf`, call: 0x40002000, blocks: [[0x40000000, 0x3000]] },
    };
  },

  async ccc_read(args) {
    needLink();
    const m = mod(args);
    const stages = [['session', 0, 0], ['sbl', 3, 3], ['upload', 512, 512], ['reset', 0, 0]];
    for (const [stage, done, total] of stages) {
      checkStop();
      await sleep(120);
      post({ type: 'event', id: currentId, data: { kind: 'progress', stage, done, total } });
    }
    await request(m.txid, '3508000000000200', '7400', 60, '35 upload 0x200');
    return { image: cccImage(), problems: cccProblems(cccImage()) };
  },

  ccc_defs() {
    return { defs: CCC_DEFS.map(d => ({ id: d.id, label: d.label })) };
  },

  ccc_guess(args) {
    const b = bytesOfHex(args.image);
    const d = CCC_DEFS.find(x => x.marker === b[0]);
    return d
      ? { id: d.id, reason: `byte 0x000 = 0x${h2(b[0])} matches ${d.label}` }
      : { id: null, reason: `byte 0x000 = 0x${h2(b[0] ?? 0)} matches no known CCF build` };
  },

  ccc_decode(args) {
    const def = CCC_DEFS.find(d => d.id === args.cccId);
    if (!def) throw opErr(`unknown CCF definition ${args.cccId}`);
    const b = bytesOfHex(args.image);
    const blocks = def.blocks.map(blk => ({
      no: blk.no,
      offset: blk.offset,
      length: blk.length,
      fields: blk.fields.map(f => {
        const raw = (b[blk.offset + f.byte] >> f.shift) & ((1 << f.bits) - 1);
        return {
          i: f.i,
          name: f.name,
          position: `${f.byte}.${f.shift}`,
          raw,
          display: f.enum?.find(([v]) => v === raw)?.[1] ?? String(raw),
          enum: f.enum ?? null,
          desc: f.desc ?? '',
        };
      }),
    }));
    return { blocks, problems: cccProblems(args.image) };
  },

  ccc_encode(args) {
    const b = bytesOfHex(args.image);
    if (args.offset !== undefined && args.offset !== null) {
      const data = bytesOfHex(String(args.value));
      if (args.offset + data.length > b.length) {
        throw opErr(`offset 0x${h3(args.offset)} + ${data.length} byte(s) is past the image`);
      }
      data.forEach((v, i) => { b[args.offset + i] = v; });
      return { image: cccFix(b) };
    }
    const def = CCC_DEFS.find(d => d.id === args.cccId);
    if (!def) throw opErr(`unknown CCF definition ${args.cccId}`);
    const blk = def.blocks.find(x => x.no === args.block);
    const f = blk?.fields.find(x => x.i === args.field);
    if (!f) throw opErr(`field ${args.field} is not in block ${args.block}`);
    const max = (1 << f.bits) - 1;
    if (!Number.isInteger(args.value) || args.value < 0 || args.value > max) {
      throw opErr(`${f.name}: ${args.value} does not fit ${f.bits} bit(s) (0..${max})`);
    }
    const at = blk.offset + f.byte;
    b[at] = (b[at] & ~(max << f.shift)) | (args.value << f.shift);
    return { image: cccFix(b) };
  },

  ccc_plan(args) {
    const orig = bytesOfHex(args.orig ?? '');
    const img = bytesOfHex(args.image ?? '');
    if (img.length !== 512) throw opErr(`image: ${img.length} byte(s), expected 512`);
    const problems = cccProblems(args.image);
    if (problems.length) throw opErr(`refusing an inconsistent image: ${problems.join('; ')}`);
    if (args.fromTxid !== null && args.fromTxid !== undefined
        && args.fromTxid !== args.module?.txid) {
      throw opErr(`this image was read from module 0x${h3(args.fromTxid)}`);
    }
    const diff = [];
    for (let i = 0; i < img.length; i++) {
      if (orig[i] !== img[i]) {
        diff.push({ offset: i, f106: i >= F106_BASE ? i - F106_BASE : null, old: orig[i], new: img[i] });
      }
    }
    if (!diff.length) throw opErr('nothing changed');
    if (!args.locate?.hw) throw opErr('F111 of this module is unknown, so the erase length is a guess');
    return { locate: args.locate, image: args.image, diff };
  },

  async ccc_write(args) {
    needLink();
    const m = mod(args);
    const img = args.plan?.image;
    if (!img) throw opErr('plan: run ccc_plan first');
    const stages = [['session', 0, 0], ['sbl', 3, 3], ['erase', 1, 1],
      ['write', 512, 512], ['verify', 512, 512], ['reset', 0, 0]];
    for (const [stage, done, total] of stages) {
      await sleep(120);
      if (stage === 'erase' && CCC_FAULT === 'erase') {
        throw opErr('aborted at 31 01 FF00 eraseMemory: NRC 22 conditionsNotCorrect. '
          + 'Nothing was erased; the module still holds its old configuration.');
      }
      if (stage === 'write' && CCC_FAULT === 'write') {
        throw opErr('aborted at 36 transferData block 148 of 256: no response. '
          + 'The block was erased and is only half written.');
      }
      post({ type: 'event', id: currentId, data: { kind: 'progress', stage, done, total } });
    }
    CCC_IMAGE = img;
    return { ok: true };
  },

  xml_asbuilt_save(args) {
    const b = bytesOfHex(args.image);
    const rows = [];
    for (let i = 0; i < b.length; i += 8) {
      rows.push(`  <BCE_MODULE><DATA>${b.slice(i, i + 8).map(h2).join('')}</DATA></BCE_MODULE>`);
    }
    return {
      text: `<?xml version="1.0" encoding="utf-8"?>\n<VEHICLE vin="${args.vin ?? ''}">\n`
        + `${rows.join('\n')}\n</VEHICLE>\n`,
    };
  },

  xml_asbuilt_load(args) {
    const text = String(args.text ?? '');
    const hex = [...text.matchAll(/<DATA>([0-9A-Fa-f]+)<\/DATA>/g)].map(x => x[1]).join('').toUpperCase();
    if (!hex) throw opErr('no <DATA> elements in that file');
    if (hex.length !== 1024) throw opErr(`image: ${hex.length / 2} byte(s), expected 512`);
    const vin = text.match(/vin="([^"]*)"/)?.[1] ?? '';
    return { vin, indir: true, image: hex };
  },

  // -- test hooks, never sent by the page --------------------------------

  /** Arm a CCC write fault: 'erase', 'write' or null. */
  async __ccc_fault(args) {
    CCC_FAULT = args.fault ?? null;
    return { fault: CCC_FAULT };
  },

  async __lost() {
    connected = null;
    post({ type: 'adapter-lost', message: 'serial port closed' });
    return {};
  },

  async __crash() {
    // Mimics a worker that died: the page must notice and say so.
    setTimeout(() => { throw new Error('mock worker crash'); }, 0);
    return {};
  },

  async __flood(args) {
    const n = args.n ?? 50_000;
    for (let i = 0; i < n; i++) {
      post({ type: 'trace', line: `${clock()} -> 22F1${h2(i & 0xff)}   (flood ${i + 1}/${n})` });
      if (i % 2000 === 1999) await sleep(0);
    }
    return { lines: n };
  },
};

async function prepare(m, args) {
  if (args.session !== null && args.session !== undefined) {
    await request(m.txid, `10${h2(args.session)}`, `50${h2(args.session)}00320190`, 60,
      `10 ${h2(args.session)}`);
  }
  if (args.level !== null && args.level !== undefined) {
    await request(m.txid, `27${h2(args.level)}`, `67${h2(args.level)}4D4F434B53`, 80, `27 ${h2(args.level)}`);
    await request(m.txid, `27${h2(args.level + 1)}`, `67${h2(args.level + 1)}`, 80, `27 ${h2(args.level + 1)}`);
  }
}

function valueOf(m, did) {
  const text = IDENT[m.txid];
  if (did === 0xf188 && text?.F188) return pad(text.F188, 24);
  if (did === 0xf111 && text?.F111) return pad(text.F111, 24);
  if (did === 0xf113 && text?.F113) return pad(text.F113, 24);
  if (did === 0xf190 && text?.F190) return hexOf(text.F190);
  return STORE[m.txid]?.[did] ?? null;
}

async function readOne(m, did, round = 1) {
  const name = defsOpen ? (DID_NAMES[did] ?? null) : null;
  if (SILENT.has(m.txid)) {
    await request(m.txid, `22${h4(did)}`, '<no response>', 30, `22 ${h4(did)}`);
    return { kind: 'did', did, hex: null, error: '<no response / timeout>', ascii: null, name, display: null };
  }
  if (REFUSES.has(m.txid)) {
    await request(m.txid, `22${h4(did)}`, nrc(0x33), 20, `22 ${h4(did)}`);
    return { kind: 'did', did, hex: null, error: 'NRC 33 securityAccessDenied', ascii: null, name, display: null };
  }
  let hex = valueOf(m, did);
  if (hex === null) {
    await request(m.txid, `22${h4(did)}`, nrc(0x31), 20, `22 ${h4(did)}`);
    return { kind: 'did', did, hex: null, error: 'NRC 31 requestOutOfRange', ascii: null, name, display: null };
  }
  // One DID moves every round, so "changes only" has something to show.
  if (did === 0xde02) hex = h4(0x02bc + round * 3);
  await request(m.txid, `22${h4(did)}`, `62${h4(did)}${hex}`, 16, `22 ${h4(did)}`);
  const ascii = [...hex.matchAll(/../g)].map(([b]) => {
    const c = parseInt(b, 16);
    return c >= 0x20 && c < 0x7f ? String.fromCharCode(c) : '.';
  }).join('');
  const display = defsOpen && did === 0xde00 ? (hex === '01' ? 'enabled' : 'disabled')
    : defsOpen && did === 0xde01 ? `${parseInt(hex, 16)} min`
      : null;
  return { kind: 'did', did, hex, error: null, ascii, name, display };
}

// ---------------------------------------------------------------- queue

let currentId = null;
let chain = Promise.resolve();

onmessage = ({ data }) => {
  if (data?.op === 'hidden') return;
  if (data?.op === 'stop') {              // must not wait for the queue
    cancelFlag = true;
    post({ type: 'log', text: 'stop requested', level: 'warn' });
    return;
  }
  const { id, op, args } = data;
  chain = chain.then(async () => {
    cancelFlag = false;
    currentId = id;
    const fn = OPS[op];
    if (!fn) {
      post({ type: 'error', id, message: `unknown operation ${op}`, code: 'op' });
      return;
    }
    try {
      post({ type: 'result', id, data: await fn(args ?? {}) });
    } catch (e) {
      const code = e instanceof Cancelled ? 'cancelled' : (e.code || 'internal');
      post({ type: 'error', id, message: e.message || String(e), code });
    } finally {
      currentId = null;
    }
  });
};

if (!P.has('silent')) post({ type: 'ready', version: 'mock-1.0' });
