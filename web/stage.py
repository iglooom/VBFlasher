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
    sbl.sha256.json              hashes of the boot loaders this repository has
    pyodide/                     the four Pyodide runtime files
    defs/                        defs.sqlite.gz and its sha256
    version.json                 git commit, dirty flag, build date

VBFs are not part of the build. The page gets them from ids/, which the server
passes on to the part-search service: `--serve` does it here, README.md shows
how for nginx.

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
import re
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request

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


WORKER = ["worker/worker.mjs", "worker/grants.mjs", "worker/files.mjs"]
TRANSPORT = ["transport/adapter.mjs", "transport/isotp.mjs", "transport/gsusb.mjs",
             "transport/stn.mjs", "transport/guard.mjs", "transport/clock.mjs"]
# The page's "mock" adapter drives the emulated bench fleet, so it ships too.
MOCK = ["test/ecu.mjs"]
# Flat in py/: this is exactly what the worker mounts into /app.
PY_REPO = ["vbf.py", "vbflasher.py", "ecu_db.py", "ford_seckey.py",
           "cgea_seckey.py", "defs.py", "gui_backend.py", "gui_ops.py", "vbf_fetch.py"]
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


def build(quiet=False):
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

    # Boot loaders are downloaded; the ones known here must match these hashes.
    pins = {p.stem.upper(): hashlib.sha256(p.read_bytes()).hexdigest()
            for p in sorted(SBL_DIR.iterdir()) if p.suffix.lower() == ".vbf"}
    if not pins:
        raise SystemExit(f"stage: no boot loaders in {SBL_DIR} to take hashes from")
    (DIST / "sbl.sha256.json").write_text(json.dumps(pins, indent=1) + "\n")
    sizes.append(("sbl.sha256.json", (DIST / "sbl.sha256.json").stat().st_size))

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
IDS_URL = "https://ids.xtlt.ru"
# Exactly the three read-only endpoints the page uses; never a free-form URL.
IDS_PATH = re.compile(r"/ids/((?:file|api/fdrs)/[A-Za-z0-9-]{8,24}|fdrs/[A-Za-z0-9_-][A-Za-z0-9._-]{0,120})")


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """Very large files are redirected to public storage; let the browser follow."""

    def redirect_request(self, *a):
        return None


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

    def do_GET(self):
        if not self.path.startswith("/ids/"):
            return super().do_GET()
        m = IDS_PATH.fullmatch(self.path)
        if not m:
            return self.send_error(400, "not a download path")
        req = urllib.request.Request(f"{self.server.ids_url}/{m.group(1)}", headers={
            "User-Agent": "VBFlasher", "Accept": "application/json, application/octet-stream"})
        try:
            r = urllib.request.build_opener(NoRedirect).open(req, timeout=60)
        except urllib.error.HTTPError as e:
            r = e                                   # its status and body are the answer
        except OSError as e:
            return self.send_error(502, f"download service: {e}")
        with r:
            self.send_response(r.status)
            for h in ("Content-Type", "Content-Length", "Content-Disposition", "Location"):
                if r.headers.get(h):
                    self.send_header(h, r.headers[h])
            self.end_headers()
            try:
                shutil.copyfileobj(r, self.wfile)
            except OSError:
                self.close_connection = True        # the length header exposes the cut
        return None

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


def serve(port=8780, directory=None, ids_url=IDS_URL):
    directory = str(directory or DIST)
    httpd = http.server.ThreadingHTTPServer(
        ("127.0.0.1", port), functools.partial(Handler, directory=directory))
    httpd.ids_url = ids_url.rstrip("/")
    print(f"serving {directory} at http://127.0.0.1:{httpd.server_port}/  (Ctrl-C to stop)")
    sys.stdout.flush()
    return httpd


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--serve", action="store_true", help="serve web/dist on 127.0.0.1")
    ap.add_argument("--port", type=int, default=8780, help="port for --serve (0 = any free port)")
    ap.add_argument("--no-build", action="store_true", help="serve what is already in web/dist")
    ap.add_argument("--ids-url", default=IDS_URL, help="part-search service behind ids/ (default: %(default)s)")
    ap.add_argument("--quiet", action="store_true")
    a = ap.parse_args(argv)
    if not a.no_build:
        build(quiet=a.quiet)
    elif not DIST.is_dir():
        raise SystemExit(f"stage: nothing to serve, {DIST} does not exist")
    if a.serve:
        httpd = serve(a.port, ids_url=a.ids_url)
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            print("\nstopped")
    return 0


if __name__ == "__main__":
    sys.exit(main())
