import { loadPyodide } from 'pyodide';
import fs from 'node:fs'; import path from 'node:path';
import { GsUsb, IsoTp } from './gsusb.mjs'; import { MockDevice } from './ecu.mjs';
// usage: node run.mjs flash '{"file":"X.vbf", ...}' | selftest | lzss X.vbf   (see ../web-app-feasibility.md)
const HERE = import.meta.dirname, REPO = path.resolve(HERE, '../..'), mode = process.argv[2];
let t = performance.now();
const py = await loadPyodide(); const boot = performance.now() - t;
const put = (src, dst) => { py.FS.mkdirTree(path.posix.dirname(dst)); py.FS.writeFile(dst, fs.readFileSync(src)); };
for (const f of ['vbf.py', 'vbflasher.py', 'ecu_db.py', 'ford_seckey.py', 'cgea_seckey.py', 'defs.py', 'gui_backend.py', 'ford_keybag.py', 'README.md']) put(`${REPO}/${f}`, `/app/${f}`);
for (const f of fs.readdirSync(`${REPO}/sbl`)) put(`${REPO}/sbl/${f}`, `/app/sbl/${f}`);
put(`${HERE}/web_shim.py`, '/app/web_shim.py');
t = performance.now();
await py.runPythonAsync(`import sys; sys.path.insert(0,'/app'); import vbf, vbflasher as vf, web_shim`);
console.log(`python ${py.runPython('sys.version.split()[0]')}  boot ${boot.toFixed(0)} ms, import app ${(performance.now() - t).toFixed(0)} ms`);

if (mode === 'selftest') {
  const out = await py.runPythonAsync(`
import io, contextlib, time
b=io.StringIO(); t=time.time(); rc=None
try:
    with contextlib.redirect_stdout(b): rc=vf.selftest()
except BaseException as e: b.write(f"\\nEXC {type(e).__name__}: {e}")
b.getvalue()+f"\\nrc={rc} {time.time()-t:.1f}s"`);
  fs.writeFileSync('st_pyodide.txt', out); console.log(out.split('\n').slice(-6).join('\n'));
} else if (mode === 'lzss') {
  put(process.argv[3], '/f.vbf');
  console.log(await py.runPythonAsync(`
import time, hashlib
v=vbf.Vbf('/f.vbf'); t=time.time(); p=v.check(); t=time.time()-t
n=sum(len(v._block_flash_data(b)) for b in v.blocks); f"{v.part}: check()={p} unpacked {n/2**20:.1f} MiB in {t:.2f}s"`));
} else {
  const opt = JSON.parse(process.argv[3] ?? '{}'), f = opt.file;
  if (!f) throw new Error('pass {"file": "<PSCM 0x730 application VBF>"}');
  put(f, '/app/' + path.basename(f));
  const seed = [0x1f, 0x7c, 0x69];
  const key = py.runPython(`list(vf.compute_key("ford", bytes.fromhex("00009B2533"), bytes.fromhex("1f7c69")))`).toJs();
  const dev = new MockDevice({ bitrate: opt.bitrate ?? 500000, maxBlock: opt.maxBlock ?? 0x82, usbLatency: opt.usb ?? 0, seed, key, dids: { F111: 'BV6T-14C262-AA', F188: 'BV6T-14C217-AF', F124: 'BV6T-14C218-AA' } });
  if (opt.silent) dev.uds = () => {}; if (opt.dieAt) { const u = dev.uds.bind(dev); let n = 0; dev.uds = p => { if (p[0] === 0x36 && ++n > opt.dieAt) return; u(p); }; }
  const can = new GsUsb(dev); await can.start(0, 500000);
  py.globals.set('can', can); py.globals.set('isotp_new', (a, b) => new IsoTp(can, a, b));
  py.globals.set('argv', py.toPy(['flash', '/app/' + path.basename(f), '--yes', '--logfile', '', ...(opt.args ?? [])]));
  py.globals.set('safe', opt.safe ?? true);
  let maxLag = 0, last = performance.now(); const iv = setInterval(() => { const n = performance.now(); maxLag = Math.max(maxLag, n - last - 10); last = n; }, 10);
  const res = await py.runPythonAsync(`
import time
web_shim.install(vbf, vf, can, isotp_new, safe)
a=vf.build_parser().parse_args(argv)
if not hasattr(a,'execute'): a.execute=True
_db=vbf.download_blocks
rate=[]
def _t(ecu, blocks, *x, **k):
    t=time.perf_counter(); r=_db(ecu, blocks, *x, **k); rate.append((sum(b['length'] for b in blocks), time.perf_counter()-t)); return r
vf.download_blocks=_t
t=time.time()
try: vf.do_flash(a); res='completed'
except BaseException as e: res=f'{type(e).__name__}: {e}'
f"{res} in {time.time()-t:.1f}s; app download " + ", ".join(f"{n/1024:.0f} KiB {n/1024/s:.1f} KiB/s" for n,s in rate[1:])`);
  clearInterval(iv);
  console.log('\nRESULT', res); console.log('stats', JSON.stringify(dev.stats)); console.log('worst event-loop stall ms', maxLag.toFixed(0));
  py.globals.set('mem', py.toPy(dev.mem)); py.globals.set('er', py.toPy(dev.erased)); py.globals.set('fp', '/app/' + path.basename(f));
  console.log(py.runPython(`
v=vbf.Vbf(fp); app=[(a,bytes(d)) for a,d in mem][-len(v.blocks):]
f"image identical: {app==[(b['start'],b['data']) for b in v.flash_blocks()]}  erase list identical: {[tuple(e) for e in er]==v.flash_erase()}"`));
}
process.exit(0);
