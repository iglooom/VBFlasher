"""Download VBFs by part number from the IDS part-search service.

    GET <base>/file/<PN>         the IDS file
    GET <base>/api/fdrs/<PN>     every FDRS release of a part (JSON)
    GET <base>/fdrs/<blob name>  one FDRS release

A file is accepted only when it is complete, its header names the requested
part and every CRC in it is right; nothing else ever reaches the cache.

VBFLASHER_IDS_URL overrides the service; an empty value disables downloads.
Standard library only.
"""
import json
import os
import re
import shutil
import tempfile
import urllib.error
import urllib.request

from vbf import Vbf

BASE = "https://ids.xtlt.ru"
PN_RE = re.compile(r"[A-Z0-9]{3,6}-[A-Z0-9]{3,8}-[A-Z0-9]{1,5}")
CHUNK = 1 << 16


class FetchError(Exception):
    """Why a file could not be had, worded for the user."""


def base_url():
    return os.environ.get("VBFLASHER_IDS_URL", BASE).rstrip("/")


def cache_dir():
    root = os.environ.get("XDG_CACHE_HOME") or os.path.join(os.path.expanduser("~"), ".cache")
    return os.path.join(root, "vbflasher", "vbf")


def part_number(text):
    """'dv6t-14c097-ab.VBF' -> 'DV6T-14C097-AB'; FetchError when it is not one."""
    pn = re.sub(r"\.vbf$", "", str(text).strip(), flags=re.I).upper()
    if not PN_RE.fullmatch(pn):
        raise FetchError(f"{text!r} is not a part number (expected e.g. DV6T-14C097-AB)")
    return pn


def check(path, pn):
    """Raise FetchError unless `path` is an intact VBF for part `pn`."""
    try:
        v = Vbf(path)
        problems = v.check()
    except (ValueError, IndexError) as e:
        raise FetchError(f"{pn}: the downloaded file is not a valid VBF ({e})")
    if re.sub(r"\s", "", v.part).upper() != pn:
        raise FetchError(f"{pn}: the downloaded file is for part {v.part or '(none)'}")
    if problems:
        raise FetchError(f"{pn}: the downloaded file is damaged: {problems[0]}")
    return v


def _open(path):
    req = urllib.request.Request(base_url() + path, headers={
        "User-Agent": "VBFlasher", "Accept": "application/json, application/octet-stream"})
    return urllib.request.urlopen(req, timeout=60)


def _save(path, fh, progress):
    with _open(path) as r:
        want = int(r.headers.get("Content-Length") or 0)
        got = 0
        while True:
            buf = r.read(CHUNK)
            if not buf:
                break
            fh.write(buf)
            got += len(buf)
            if progress:
                progress(got, want)
    if want and got != want:
        raise FetchError(f"the download stopped at {got} of {want} bytes")


def _fdrs_path(pn):
    """Path of the newest published FDRS VBF of a part, or None."""
    with _open(f"/api/fdrs/{pn}") as r:
        objs = json.load(r).get("objects") or []
    vbfs = [o for o in objs if str(o.get("extension", "")).upper() == "VBF"
            and re.fullmatch(r"[\w.-]+", o.get("blob_name", ""))]
    if not vbfs:
        return None
    return "/fdrs/" + max(vbfs, key=lambda o: o.get("timestamp_utc") or "")["blob_name"]


def fetch(part, progress=None):
    """Return the path of a verified VBF for `part`, downloading it if needed."""
    pn = part_number(part)
    dest = os.path.join(cache_dir(), pn + ".vbf")
    if os.path.exists(dest):
        try:
            check(dest, pn)
            return dest
        except FetchError:
            os.remove(dest)                 # damaged on disk: get it again
    if not base_url():
        raise FetchError(f"{pn}: downloads are disabled (VBFLASHER_IDS_URL is empty)")
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=pn + ".", suffix=".part", dir=os.path.dirname(dest))
    try:
        with os.fdopen(fd, "wb") as fh:
            try:
                _save(f"/file/{pn}", fh, progress)
            except urllib.error.HTTPError as e:
                if e.code != 404:
                    raise
                path = _fdrs_path(pn)
                if path is None:
                    raise FetchError(f"{pn}: {base_url()} does not have this part number")
                fh.seek(0)
                fh.truncate()
                _save(path, fh, progress)
        check(tmp, pn)
        os.replace(tmp, dest)
    except urllib.error.HTTPError as e:
        raise FetchError(f"{pn}: {base_url()} answered HTTP {e.code}")
    except (OSError, ValueError) as e:      # URLError, timeouts, bad JSON
        raise FetchError(f"{pn}: download from {base_url()} failed: {e}")
    finally:
        if os.path.exists(tmp):
            os.remove(tmp)
    return dest


def download(parts, outdir):
    """The `download` subcommand. Returns the number of parts that failed."""
    os.makedirs(outdir, exist_ok=True)
    bad = 0
    for part in parts:
        try:
            src = fetch(part)
            dst = os.path.join(outdir, os.path.basename(src))
            shutil.copyfile(src, dst)
            v = Vbf(dst)
            print(f"   OK   {v.part:18s} {v.ptype:8s} {os.path.getsize(dst):>10} B  {dst}")
        except FetchError as e:
            print(f"   FAIL {e}")
            bad += 1
    return bad
