// Real-adapter bench test. Every request goes through guard.mjs: read-only, plus a
// RAM-only SBL test that cannot erase or write flash.
import { loadPyodide } from './node_modules/pyodide/pyodide.mjs';
import { GsUsb, IsoTp } from './gsusb.mjs'; import { MockDevice } from './ecu.mjs';
import { StnSerial, StnIsoTp } from './stn.mjs'; import { guarded, armSbl, disarm } from './guard.mjs';
const bytes = h => h.match(/../g).map(x => parseInt(x, 16));
const say = (text, cls) => postMessage({ log: text, cls });
let py, can, dev, tp, stn;

const noRaw = { send() { throw new Error('blocked: broadcast frames are disabled on this page'); } };

async function boot() {
  py = await loadPyodide({ stdout: t => say(t), stderr: t => say(t, 'bad') });
  py.FS.mkdirTree('/app');
  for (const [u, n] of [...['vbf', 'vbflasher', 'ecu_db', 'ford_seckey', 'cgea_seckey'].map(n => [`../../${n}.py`, n]), ['web_shim.py', 'web_shim']]) {
    const r = await fetch(u, { cache: 'no-store' }); if (!r.ok) throw new Error(`${u}: HTTP ${r.status}`);
    py.FS.writeFile(`/app/${n}.py`, new Uint8Array(await r.arrayBuffer()));
  }
  await py.runPythonAsync(`import sys; sys.path.insert(0,'/app'); import vbf, vbflasher as vf, web_shim`);
}
const cli = async argv => {
  py.globals.set('argv', py.toPy(argv));
  await py.runPythonAsync(`
a=vf.build_parser().parse_args(argv)
try: {'ident':vf.do_ident,'dtc':vf.do_dtc,'readdid':vf.do_readdid}[argv[0]](a)
except SystemExit as e: print('stopped:', e)`);
};
async function use(own, make) {
  tp = own; py.globals.set('can', noRaw); py.globals.set('isotp_new', make);
  await py.runPythonAsync(`web_shim.install(vbf, vf, can, isotp_new)`);
}
const quant = (a, q) => a[Math.min(a.length - 1, Math.floor(a.length * q))];

const ops = {
  async connect({ adapter, port, channel, bitrate, tx, rx, mock }) {
    if (adapter === 'serial' && !mock) {
      const p = (await navigator.serial.getPorts())[port];
      if (!p) throw new Error('no permitted serial port');
      const s = new StnSerial(p, t => say(t)); s.onLost = () => say('adapter lost: serial port closed', 'bad');
      try { await s.start({ tx, rx, bitrate }); } catch (e) { if (s.running) await s.close(); throw e; }
      stn = s; const t = new StnIsoTp(stn);                    // one shared, half-duplex exchange
      say(`CAN at ${bitrate / 1000} kbit/s on ${bitrate === 125000 ? 'MS-CAN pins 3/11' : 'HS-CAN pins 6/14'}`);
      return use(guarded(t), () => guarded(t));
    }
    if (mock) dev = new MockDevice({ tx, rx, bitrate, maxBlock: 0xfff, seed: bytes('69a30be57a9a14d7eacdfe811b11ec36'), key: bytes('dcc5de2b7bc8fccf3b3878db9966ea10c048'), dids: { F188: 'MOCK-14G583-AA', F111: 'NL1T-14G588-AA', F113: 'MOCK-A', F124: 'MOCK-B' } });
    else {
      dev = (await navigator.usb.getDevices()).find(d => d.vendorId === 0x1d50 && d.productId === 0x606f);
      if (!dev) throw new Error('no permitted gs_usb adapter');
      await dev.open();
      if (!dev.configuration) await dev.selectConfiguration(1);
      await dev.claimInterface(0);
      say(`claimed ${dev.manufacturerName} / ${dev.productName}  serial ${dev.serialNumber}`);
    }
    can = new GsUsb(dev); can.onError = e => say(`adapter lost: ${e.message}`, 'bad');
    await can.start(channel, bitrate);
    say(`channel ${channel} running at ${bitrate / 1000} kbit/s`);
    await use(guarded(new IsoTp(can, tx, rx)), (a, b) => guarded(new IsoTp(can, a, b)));
  },
  ident: ({ ecu }) => cli(['ident', ecu]),
  dtc: ({ ecu }) => cli(['dtc', ecu]),
  async readdid({ ecu, did }) { await cli(['readdid', ecu, did]); },
  async sbltest({ ecu }) {
    const names = py.runPython(`import ecu_db; _p=ecu_db.resolve(${JSON.stringify(ecu)}); [r.filename for r in _p.sbls] if _p else []`).toJs();
    if (!names.length) throw new Error(`no SBL registered for ${ecu}`);
    py.FS.mkdirTree('/app/sbl');
    for (const n of names) {
      const r = await fetch(`../../sbl/${encodeURIComponent(n)}`, { cache: 'no-store' });
      if (r.ok) py.FS.writeFile(`/app/sbl/${n}`, new Uint8Array(await r.arrayBuffer()));
    }
    py.globals.set('arm', (call, blocks) => armSbl({ call, blocks: blocks.toJs().map(([start, length]) => ({ start, length })) }));
    py.globals.set('ecu_sel', ecu);
    const t = performance.now();
    try {
      const ok = await py.runPythonAsync(`
import os
# Open the guard for exactly the SBL that the unmodified flash code selects.
_real=vf.resolve_sbl
def _resolve(*x, **k):
    path,name,why=_real(*x, **k); v=vbf.Vbf(path)
    assert v.ptype=='SBL' and not v.erase and not v.check(), 'not a clean RAM-only SBL'
    arm(v.call, [[b['start'],b['length']] for b in v.wire_blocks()]); return path,name,why
vf.resolve_sbl=_resolve
a=vf.build_parser().parse_args(['flash', ecu_sel, '--test-sbl', '--yes', '--logfile', ''])
if not hasattr(a,'execute'): a.execute=True
try: vf.do_flash(a); _ok=True
except (SystemExit, OSError, AssertionError) as e: print('stopped:', e); _ok=False
finally: vf.resolve_sbl=_real
_ok`);
      say(ok ? `SBL TEST PASSED in ${((performance.now() - t) / 1000).toFixed(1)} s: loaded and started from the browser, then reset` : 'SBL test failed. Nothing was erased or written; power-cycle the module if it does not answer.', ok ? 'good' : 'bad');
    } finally { disarm(); }
  },
  async soak({ n }) {
    const cases = [['single frame', [0x22, 0xf1, 0x88]], ['multi-frame both ways', [0x22, 0xf1, 0x88, 0xf1, 0x11, 0xf1, 0x13, 0xf1, 0x24]]];
    for (const [name, req] of cases) {
      const t = []; let lost = 0, wrong = 0, first = null; tp.flush();
      for (let i = 0; i < n; i++) {
        const a = performance.now(); await tp.send(req); const r = await tp.recv(1000);
        if (!r) { lost++; continue; }
        t.push(performance.now() - a); const h = r.join(); first ??= h; if (h !== first || r[0] !== 0x62) wrong++;
        if (i % 100 === 99) postMessage({ progress: `${name}: ${i + 1}/${n}` });
      }
      t.sort((x, y) => x - y);
      say(`${name}: ${n} requests, ${lost} lost, ${wrong} wrong` + (t.length ? `, median ${quant(t, .5).toFixed(2)} ms, p99 ${quant(t, .99).toFixed(2)} ms, max ${t.at(-1).toFixed(2)} ms` : ''), lost || wrong ? 'bad' : 'good');
    }
    if (can) say(`CAN error frames since connect: ${can.errors ?? 0}`);
  },
  async disconnect() { tp?.close(); if (stn) { const s = stn; stn = null; await s.stop(); say('released'); return; } if (can) { try { await can.stop(); } catch {} } if (dev?.close) { await dev.releaseInterface(0); await dev.close(); } can = dev = null; say('released'); },
};
const ready = boot().then(() => postMessage({ ready: true }), e => say('startup failed: ' + e.message, 'bad'));
let chain = ready;
onmessage = ({ data }) => { chain = chain.then(async () => {
  let ok = true;
  try { await ops[data.op](data); } catch (e) { ok = false; say(`${data.op}: ${e.message}`, 'bad'); }
  postMessage({ done: data.op, ok });
}); };
