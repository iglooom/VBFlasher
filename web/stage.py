#!/usr/bin/env python3
"""Assemble web/dist from an explicit allow-list, and serve it for testing.

    python3 stage.py                 build web/dist and print what went in
    python3 stage.py --serve         build, then serve it on 127.0.0.1:8780
    python3 stage.py --serve --port 0 --no-build
                                     serve an existing build on a free port

Only the files listed here are copied, so nothing else in the repository can
leak into a deployment: every entry is checked and a missing one is a hard
error. The result is self-contained and position independent — every URL in
the page is relative, so `web/dist` works in a sub-directory of a private
HTTPS server just as well as at its root.

Layout (web-contract.md addendum):
    index.html app.css app/      the page
    worker/ transport/ test/     the worker, the transport and the mock fleet
    py/                          the Python core, flat (mounted into /app)
    sbl/                         boot loaders the CCC path needs
    pyodide/                     the four Pyodide runtime files
    defs/                        defs.sqlite.gz and its sha256
    version.json                 git commit, dirty flag, build date

Python standard library only.
"""
import argparse
import functools
import gzip
import hashlib
import http.server
import json
import os
import pathlib
import shutil
import subprocess
import sys
import time

HERE = pathlib.Path(__file__).resolve().parent
REPO = HERE.parent
DIST = HERE / "dist"

# --------------------------------------------------------------------------
# the allow-list: (source, destination inside dist)
# --------------------------------------------------------------------------
PAGE = ["index.html", "app.css"]
# Everything under app/ is page code by construction; enumerate it so a new tab
# module cannot be forgotten, and refuse a build with no page modules at all.
def app_files():
    out = [str(p.relative_to(HERE)) for p in sorted((HERE / "app").rglob("*.js"))]
    if not out:
        raise SystemExit("stage: web/app has no JavaScript modules")
    return out


WORKER = ["worker/worker.mjs", "worker/grants.mjs"]
TRANSPORT = ["transport/adapter.mjs", "transport/isotp.mjs", "transport/gsusb.mjs",
             "transport/stn.mjs", "transport/guard.mjs", "transport/clock.mjs"]
# The page's "mock" adapter drives the emulated bench fleet, so it ships too.
MOCK = ["test/ecu.mjs"]
# Flat in py/: this is exactly what the worker mounts into /app.
PY_REPO = ["vbf.py", "vbflasher.py", "ecu_db.py", "ford_seckey.py",
           "cgea_seckey.py", "defs.py", "gui_backend.py", "gui_ops.py"]
PY_WORKER = ["web_api.py", "web_shim.py"]
PYODIDE = ["pyodide.mjs", "pyodide.asm.mjs", "pyodide.asm.wasm", "python_stdlib.zip"]
# loadPyodide reads the lock file at start-up even with no packages to install.
PYODIDE_EXTRA = ["pyodide-lock.json"]
DEFS_DB = REPO / "defs" / "vbflasher_defs.sqlite"
SBL_DIR = REPO / "sbl"

MIME = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".wasm": "application/wasm",
    ".zip": "application/zip",
    ".gz": "application/gzip",
    ".py": "text/x-python; charset=utf-8",
    ".vbf": "application/octet-stream",
    ".sha256": "text/plain; charset=utf-8",
    ".sqlite": "application/vnd.sqlite3",
}


def human(n):
    for unit in ("B", "KiB", "MiB", "GiB"):
        if n < 1024 or unit == "GiB":
            return f"{n:.0f} {unit}" if unit == "B" else f"{n:.1f} {unit}"
        n /= 1024.0


def pyodide_dir():
    """node_modules/pyodide, wherever the dev tree keeps it."""
    for p in (HERE / "node_modules" / "pyodide",
              REPO / "docs" / "web-poc" / "node_modules" / "pyodide"):
        if (p / "pyodide.mjs").exists():
            return p.resolve()
    raise SystemExit(
        "Pyodide is not installed: run `npm install` in web/ (or link "
        "web/node_modules to docs/web-poc/node_modules) and try again.")


def git(*args):
    """Read-only git. Returns '' when git or the repository is unavailable."""
    try:
        r = subprocess.run(("git", "-C", str(REPO)) + args, check=False,
                           capture_output=True, text=True, timeout=10)
    except (OSError, subprocess.SubprocessError):
        return ""
    return r.stdout.strip() if r.returncode == 0 else ""


def copy(src: pathlib.Path, dst: pathlib.Path, what: str, sizes: list):
    if not src.is_file():
        raise SystemExit(f"stage: {what} is missing: {src}")
    dst.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(src, dst)
    sizes.append((str(dst.relative_to(DIST)), dst.stat().st_size))


def build(sbl_names=None, quiet=False):
    """Fill web/dist. Returns the list of (path, size) that went in."""
    if DIST.exists():
        shutil.rmtree(DIST)
    DIST.mkdir(parents=True)
    sizes = []

    for rel in PAGE + app_files() + WORKER + TRANSPORT + MOCK:
        copy(HERE / rel, DIST / rel, "page file", sizes)
    for name in PY_REPO:
        copy(REPO / name, DIST / "py" / name, "python module", sizes)
    for name in PY_WORKER:
        copy(HERE / "worker" / name, DIST / "py" / name, "python module", sizes)

    pyo = pyodide_dir()
    for name in PYODIDE + PYODIDE_EXTRA:
        copy(pyo / name, DIST / "pyodide" / name, "Pyodide runtime file", sizes)

    # Boot loaders: every SBL any registered profile can ask for.
    names = sbl_names if sbl_names is not None else sbl_list()
    on_disk = {p.name.lower(): p for p in SBL_DIR.iterdir() if p.is_file()}
    for name in sorted(names):
        # The registered spelling is what Python opens; the file on disk may
        # differ in case only, so copy it under the name ecu_db uses.
        copy(on_disk.get(name.lower(), SBL_DIR / name), DIST / "sbl" / name,
             "boot loader", sizes)

    # Definitions: packed, with the hash the worker checks it against.
    if not DEFS_DB.is_file():
        raise SystemExit(f"stage: the definitions database is missing: {DEFS_DB}")
    gz = DIST / "defs" / "defs.sqlite.gz"
    gz.parent.mkdir(parents=True, exist_ok=True)
    digest = hashlib.sha256()
    with open(DEFS_DB, "rb") as fin, gzip.GzipFile(gz, "wb", compresslevel=9, mtime=0) as fout:
        while True:
            chunk = fin.read(1 << 20)
            if not chunk:
                break
            fout.write(chunk)
    with open(gz, "rb") as f:
        while True:
            chunk = f.read(1 << 20)
            if not chunk:
                break
            digest.update(chunk)
    sha = digest.hexdigest()
    (DIST / "defs" / "defs.sqlite.gz.sha256").write_text(f"{sha}  defs.sqlite.gz\n")
    sizes.append(("defs/defs.sqlite.gz", gz.stat().st_size))
    sizes.append(("defs/defs.sqlite.gz.sha256", 72))

    commit = git("rev-parse", "--short=12", "HEAD")
    version = {
        "commit": commit or "unknown",
        "dirty": bool(git("status", "--porcelain")),
        "date": time.strftime("%Y-%m-%d %H:%M:%S%z"),
        "defs_sha256": sha,
    }
    (DIST / "version.json").write_text(json.dumps(version, indent=1) + "\n")
    sizes.append(("version.json", (DIST / "version.json").stat().st_size))

    if not quiet:
        report(sizes, version)
    return sizes


def sbl_list():
    """Every SBL filename ecu_db can ask for that this repository actually has.

    Names are matched case-insensitively (the repo holds both .vbf and .VBF).
    An SBL ecu_db registers but nobody shipped is reported and left out: it
    cannot be deployed, and the page says so when a module asks for it."""
    sys.path.insert(0, str(REPO))
    import ecu_db                                   # noqa: E402  (repo module)
    on_disk = {p.name.lower(): p.name for p in SBL_DIR.iterdir() if p.is_file()}
    want = set()
    for p in ecu_db.ECUS.values():
        want.update(r.filename for r in p.sbls if r.filename)
        if p.default_sbl:
            want.add(p.default_sbl)
    names, missing = set(), []
    for n in want:
        real = on_disk.get(n.lower())
        if real is None:
            missing.append(n)
        else:
            names.add(real)
            if real != n:
                names.add(n)                        # Python opens it by the registered name
    if missing:
        print(f"note: {len(missing)} boot loader(s) in ecu_db are not in sbl/ and "
              f"are not deployed: {', '.join(sorted(missing))}")
    return names


def report(sizes, version):
    groups = {}
    for path, n in sizes:
        groups.setdefault(path.split("/")[0] if "/" in path else ".", []).append((path, n))
    total = 0
    for group in sorted(groups):
        files = groups[group]
        sub = sum(n for _, n in files)
        total += sub
        print(f"{group + '/' if group != '.' else 'root':<12} {len(files):>4} file(s)  {human(sub):>10}")
        for path, n in sorted(files, key=lambda x: -x[1])[:3]:
            print(f"    {human(n):>10}  {path}")
    print(f"{'total':<12} {len(sizes):>4} file(s)  {human(total):>10}")
    print(f"version: {version['commit']}{' dirty' if version['dirty'] else ''} {version['date']}")
    print(f"built: {DIST}")


# --------------------------------------------------------------------------
# local test server
# --------------------------------------------------------------------------
class Handler(http.server.SimpleHTTPRequestHandler):
    """Serves web/dist only. SimpleHTTPRequestHandler already refuses to walk
    out of its directory (it normalises the path and drops '..'), and
    translate_path is re-checked here so a crafted request cannot escape."""

    extensions_map = {**http.server.SimpleHTTPRequestHandler.extensions_map, **MIME}

    def translate_path(self, path):
        full = pathlib.Path(super().translate_path(path)).resolve()
        root = pathlib.Path(self.directory).resolve()
        if full != root and root not in full.parents:
            return str(root / "__forbidden__")      # 404, never a file outside
        return str(full)

    def end_headers(self):
        self.send_header("Cache-Control", "no-cache")
        # The page needs no cross-origin isolation (no SharedArrayBuffer), but
        # keep it from being framed by anybody.
        self.send_header("X-Content-Type-Options", "nosniff")
        super().end_headers()

    def log_message(self, fmt, *args):
        if os.environ.get("STAGE_QUIET"):
            return
        super().log_message(fmt, *args)


def serve(port=8780, directory=None):
    directory = str(directory or DIST)
    httpd = http.server.ThreadingHTTPServer(
        ("127.0.0.1", port), functools.partial(Handler, directory=directory))
    print(f"serving {directory} at http://127.0.0.1:{httpd.server_port}/  (Ctrl-C to stop)")
    sys.stdout.flush()
    return httpd


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--serve", action="store_true", help="serve web/dist on 127.0.0.1")
    ap.add_argument("--port", type=int, default=8780, help="port for --serve (0 = any free port)")
    ap.add_argument("--no-build", action="store_true", help="serve what is already in web/dist")
    ap.add_argument("--quiet", action="store_true")
    a = ap.parse_args(argv)
    if not a.no_build:
        build(quiet=a.quiet)
    elif not DIST.is_dir():
        raise SystemExit(f"stage: nothing to serve, {DIST} does not exist")
    if a.serve:
        httpd = serve(a.port)
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            print("\nstopped")
    return 0


if __name__ == "__main__":
    sys.exit(main())
