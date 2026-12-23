import { loadPyodide } from './node_modules/pyodide/pyodide.mjs';
import { GsUsb, IsoTp } from './gsusb.mjs'; import { MockDevice } from './ecu.mjs';
onmessage = async ({ data: o }) => {
  try {
    postMessage({ worker: true, usb: 'usb' in navigator, serial: 'serial' in navigator });
    let t = performance.now(); const py = await loadPyodide({ indexURL: './node_modules/pyodide/', stdout: () => {} });
    postMessage(`boot ${(performance.now() - t).toFixed(0)} ms`);
    py.FS.mkdirTree('/app/sbl');
    for (const [u, d] of [...['vbf', 'vbflasher', 'ecu_db', 'ford_seckey', 'cgea_seckey'].map(n => [`../../${n}.py`, `/app/${n}.py`]), ['web_shim.py', '/app/web_shim.py'], ['../../sbl/BV6T-14C220-AA.vbf', '/app/sbl/BV6T-14C220-AA.vbf'], ['app.vbf', '/app/app.vbf']])
      py.FS.writeFile(d, new Uint8Array(await (await fetch(u)).arrayBuffer()));
    await py.runPythonAsync(`import sys; sys.path.insert(0,'/app'); import vbf, vbflasher as vf, web_shim`);
    const key = py.runPython(`list(vf.compute_key("ford", bytes.fromhex("00009B2533"), bytes.fromhex("1f7c69")))`).toJs();
    const dev = new MockDevice({ bitrate: o.bitrate, usbLatency: o.usb ?? 0, seed: [0x1f, 0x7c, 0x69], key, dids: { F111: 'BV6T-14C262-AA', F188: 'BV6T-14C217-AF' } });
    const can = new GsUsb(dev); await can.start(0, 500000);
    py.globals.set('can', can); py.globals.set('isotp_new', (a, b) => new IsoTp(can, a, b));
    t = performance.now();
    const res = await py.runPythonAsync(`
web_shim.install(vbf, vf, can, isotp_new)
a=vf.build_parser().parse_args(['flash','/app/app.vbf','--yes','--logfile',''])
if not hasattr(a,'execute'): a.execute=True
import time; rate=[]; _db=vbf.download_blocks
def _t(e,b,*x,**k):
    t=time.perf_counter(); r=_db(e,b,*x,**k); rate.append(sum(q['length'] for q in b)/1024/(time.perf_counter()-t)); return r
vf.download_blocks=_t
try: vf.do_flash(a); res='completed'
except BaseException as e: res=f'{type(e).__name__}: {e}'
f"{res}, app download {rate[-1]:.1f} KiB/s"`);
    py.globals.set('mem', py.toPy(dev.mem));
    const ok = py.runPython(`v=vbf.Vbf('/app/app.vbf'); [(a,bytes(d)) for a,d in mem][-len(v.blocks):]==[(b['start'],b['data']) for b in v.flash_blocks()]`);
    postMessage({ res, sec: ((performance.now() - t) / 1000).toFixed(1), identical: ok, stats: dev.stats }); postMessage('END');
  } catch (e) { postMessage('ERR ' + e + '\n' + e.stack); postMessage('END'); }
};
