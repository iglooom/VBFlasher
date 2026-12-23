#!/usr/bin/env python3
"""Qt-free operations shared by the desktop GUI and the browser worker.

Everything here is lifted out of `vbflasher_gui.py`'s job functions with the Qt
parts removed. The request order, the sessions, the unlock levels, the retries
and the refusals are those of the tab named in each docstring, so the two front
ends cannot drift apart. The Central Car Configuration read and write reuse the
CLI's own `_open_sbl_session` / `upload_block` / `erase_region` /
`download_raw_block` / `verify_routine`, in the order `do_memread` and
`do_memwrite` call them, including the reset in `finally`.

Conventions:
  * a function takes a `gui_backend.Link` (or, for the SBL paths, a
    `gui_backend.Target`) plus plain Python data, and returns plain data;
  * `report` is `callable(dict)` and gets one event per step, each with a
    `kind`; `None` disables it;
  * `cancel` is anything with `is_set()` and `wait(timeout)` (a
    `threading.Event`, or the worker's cooperative one). Functions raise
    `Cancelled` or return early, exactly where the GUI job did;
  * progress text is printed as the GUI printed it — the caller captures stdout.
"""
import contextlib
import time
from types import SimpleNamespace

import defs as D
import ecu_db
import gui_backend as B
import vbflasher as vf
from vbf import (Vbf, download_raw_block, dtc_code, dtc_is_actual,  # noqa: F401
                 dtc_status_str, erase_region, upload_block, verify_routine)

IDENT_DIDS = B.IDENT_DIDS


class Cancelled(Exception):
    """The user pressed Stop. Raised only where the GUI job would have quit."""


class _NeverSet:
    """Stand-in cancel flag for callers that have no Stop button."""

    def is_set(self):
        return False

    def wait(self, timeout=None):
        if timeout:
            time.sleep(timeout)
        return False


def _flag(cancel):
    return _NeverSet() if cancel is None else cancel


def _emit(report, event):
    if report is not None:
        report(event)


def _check(cancel):
    if cancel is not None and cancel.is_set():
        raise Cancelled("stopped")


def hx(b):
    return b.hex().upper() if b is not None else ""


def parse_hex(s):
    """vbflasher_gui.parse_hex: hex bytes, with 0x / spaces / colons allowed."""
    s = (s or "").replace("0x", "").replace("0X", "").replace(" ", "").replace(":", "")
    if len(s) % 2 or any(c not in "0123456789abcdefABCDEF" for c in s):
        raise ValueError(f"not hex bytes: {s!r}")
    return bytes.fromhex(s)


def parse_raw(text):
    """FieldDelegate._parse_raw: '6', '0x06', '06h' or a label ending '(0x6)'."""
    t = str(text).strip()
    if t.endswith(")") and "(0x" in t:
        t = t[t.rindex("(0x") + 1:-1]
    if t.lower().endswith("h"):
        t = "0x" + t[:-1]
    return int(t, 0) if t.lower().startswith("0x") else int(t)


# --------------------------------------------------------------------------
# field codec (FieldDelegate.createEditor / setModelData, without the widgets)
# --------------------------------------------------------------------------
def field_form(f):
    """Which editor FieldDelegate would offer: 'enum', 'text', 'raw' or 'hex'."""
    if f.enum:
        return "enum"
    if f.type == "ascii":
        return "text"
    if f.is_editable_scalar():
        return "raw"
    return "hex"


def set_field(f, payload, value, form="raw"):
    """Apply one field edit the way FieldDelegate.setModelData does.

    form 'raw'  — an integer (the enum combo, or the Raw column which also
                  accepts values the definition does not list);
         'text' — ASCII text for an ascii field, else a typed number;
         'hex'  — hex bytes for a wide / bytes / dtc field.
    """
    if form == "hex":
        return f.set_bytes(payload, parse_hex(value))
    if form == "text":
        if f.type == "ascii":
            return f.set_bytes(payload, str(value).encode("latin-1", "replace"))
        return f.set_raw(payload, parse_raw(value))
    v = value if isinstance(value, int) else parse_raw(value)
    return f.set_raw(payload, v)


def sorted_fields(dd):
    """MSB-first field order (byte 0 first), so a field index means one thing
    in both front ends."""
    return sorted(dd.fields, key=lambda f: -f.msb)


# --------------------------------------------------------------------------
# modules and identity (ModulesTab._scan, DirectConfigTab.identify)
# --------------------------------------------------------------------------
def module_list(profiles=None):
    """Registered modules, sorted by name as the Modules tab lists them."""
    src = ecu_db.ECUS if profiles is None else profiles
    out = []
    for txid in sorted(src, key=lambda t: (src[t].name.casefold(), t)):
        p = src[txid]
        out.append({"txid": txid, "rxid": p.resp_id(), "name": p.name,
                    "short": p.aliases[0] if p.aliases else f"0x{txid:03X}",
                    "bus": p.bus,
                    "hasSbl": bool(p.sbls or p.default_sbl)})
    return out


def ident(link, dids=IDENT_DIDS):
    """DirectConfigTab.identify: wake, then the identity DIDs."""
    link.wake()
    res = link.ident(dids)
    for k, v in res.items():
        print(f"   {k}: {B.text(v) if v else '—'}")
    return res


def probe(link):
    """ModulesTab._scan's liveness test: a short wake, then F111 as a fallback.

    A module that ignores 3E 00 but answers 22 F111 is present, not silent.
    """
    alive = link.wake(tries=2, timeout=0.3) is not None
    if not alive:
        p, _ = link.read(0xF111, timeout=0.4)
        alive = p is not None
    return alive


def scan(open_link, txids, report=None, cancel=None):
    """ModulesTab._scan over several modules. `open_link(txid)` returns a Link
    (used as a context manager); an OpError for one module is reported, not
    raised, so one dead bus does not end the scan."""
    present = total = 0
    for txid in txids:
        if cancel is not None and cancel.is_set():
            return {"present": present, "total": total, "stopped": True}
        total += 1
        try:
            with open_link(txid) as ln:
                # ln.ident, not ident(): ModulesTab._scan has already woken the
                # module in probe() and does not poke it a second time.
                res = ln.ident(IDENT_DIDS) if probe(ln) else None
            print(f"   0x{txid:03X}: " + ("present" if res is not None
                                          else "no response"))
            present += res is not None
            _emit(report, {"kind": "scan", "txid": txid,
                           "present": res is not None, "dids": res})
        except B.OpError as e:
            print(f"   0x{txid:03X}: {e}")
            _emit(report, {"kind": "scan", "txid": txid, "present": False,
                           "dids": None, "error": str(e)})
    return {"present": present, "total": total, "stopped": False}


# --------------------------------------------------------------------------
# DTCs (DtcTab)
# --------------------------------------------------------------------------
def read_dtcs(link, mask=0xFF):
    """DtcTab.read: wake, then 19 02 with the status mask."""
    link.wake()
    dtcs, avail = link.read_dtcs(mask)
    if dtcs is None:
        raise B.OpError("no valid 19 02 response (module silent or refused)")
    print(f"   {len(dtcs)} DTC(s), availability mask 0x{avail:02X}")
    return dtcs, avail


def clear_dtcs(link):
    """DtcTab.clear: wake, then 14 FFFFFF."""
    link.wake()
    ok = link.clear_dtcs()
    print("   14 clearDiagnosticInformation:", "OK (54)" if ok else "FAILED")
    return ok


def scan_dtcs(open_link, txids, mask=0xFF, report=None, cancel=None):
    """DtcTab.scan: a short wake per module, then 19 02 on the ones that answer."""
    total = 0
    for txid in txids:
        if cancel is not None and cancel.is_set():
            return {"total": total, "stopped": True}
        total += 1
        try:
            with open_link(txid) as ln:
                if ln.wake(tries=2, timeout=0.3) is None:
                    _emit(report, {"kind": "dtc", "txid": txid, "dtcs": None})
                    continue
                dtcs, _ = ln.read_dtcs(mask)
            n = sum(1 for _, s in dtcs or [] if dtc_is_actual(s))
            print(f"   0x{txid:03X}: {'-' if dtcs is None else n} actual "
                  f"/ {'-' if dtcs is None else len(dtcs)} total")
            _emit(report, {"kind": "dtc", "txid": txid, "dtcs": dtcs})
        except B.OpError as e:
            print(f"   0x{txid:03X}: {e}")
            _emit(report, {"kind": "dtc", "txid": txid, "dtcs": None,
                           "error": str(e)})
    return {"total": total, "stopped": False}


def clear_dtcs_all(buses, repeat=5):
    """DtcTab.clear_all: functional 7DF 14 FFFFFF per bus, unconfirmed."""
    sent = []
    for bus in buses:
        vf.functional_broadcast(bus, [[0x14, 0xFF, 0xFF, 0xFF]], can_id=0x7DF,
                                repeat=repeat)
        print(f"   {bus}: sent 7DF 04 14 FF FF FF x{repeat} [unconfirmed]")
        sent.append(bus)
    return sent


# --------------------------------------------------------------------------
# raw DIDs (DidTab)
# --------------------------------------------------------------------------
def prep(link, session=None, level=None, secret=None):
    """DidTab._prep: optional session, then optional unlock.

    The settle before requestSeed happens only when a session was requested,
    as in the GUI (in the default session no bootloader is being entered).
    """
    if session is not None:
        link.session(session)
    if level is not None:
        link.unlock(level, secret, settle=session is not None)


def read_dids(link, dids, session=None, level=None, secret=None, report=None,
              cancel=None, timeout=3.0):
    """DidTab.read: wake, session/unlock, then one 22 per DID."""
    link.wake()
    prep(link, session, level, secret)
    ok = 0
    for d in dids:
        _check(cancel)
        p, err = link.read(d, timeout=timeout)
        ok += p is not None
        _emit(report, {"kind": "did", "did": d, "hex": p, "error": err})
    return {"ok": ok, "total": len(dids)}


def write_did(link, did, data, session=None, level=None, secret=None,
              report=None):
    """DidTab.write: read before, session/unlock, 2E, read back."""
    link.wake()
    before, err = link.read(did)
    print(f"   before: {hx(before) if before is not None else err}")
    prep(link, session, level, secret)
    ok, resp = link.write(did, data)
    print(f"   2E {did:04X}: {'OK' if ok else 'FAIL'} {resp}")
    after, err2 = link.read(did)
    _emit(report, {"kind": "did", "did": did, "hex": after, "error": err2})
    print("   verified: read-back matches" if after == data else
          "   !! read-back does NOT match")
    return {"ok": ok, "reply": resp, "before": before, "after": after,
            "match": after == data}


def poll_dids(link, dids, session=None, level=None, secret=None, interval=1.0,
              changes=True, until=None, report=None, cancel=None):
    """DidTab.start_poll: re-enters session/security when the module drops it.

    `until` is a byte prefix of the FIRST DID that stops the poll.
    """
    cancel = _flag(cancel)
    keep = session is not None or level is not None
    last = {}
    rounds = 0
    reached = False
    link.wake()
    prep(link, session, level, secret)
    if keep:
        link.start_keepalive()
    while not cancel.is_set():
        first = None
        for i, d in enumerate(dids):
            p, err = link.read(d)
            if err and keep and any(x in err for x in ("33", "7E", "7F")) \
                    and p is None:
                print(f"   {d:04X} {err} -> re-entering session/security")
                link.stop_keepalive()
                prep(link, session, level, secret)
                link.start_keepalive()
                p, err = link.read(d)
            if i == 0:
                first = p
            val = hx(p) if p is not None else err
            if not changes or last.get(d) != val:
                _emit(report, {"kind": "did", "did": d, "hex": p, "error": err})
            last[d] = val
        rounds += 1
        if until is not None and first is not None and first.startswith(until):
            print(f"   {dids[0]:04X} reached {hx(until)} — stopping")
            reached = True
            break
        cancel.wait(interval)
    link.stop_keepalive()
    print("   poll stopped")
    return {"rounds": rounds, "stopped": cancel.is_set(), "reached": reached}


# --------------------------------------------------------------------------
# module configuration (DirectConfigTab)
# --------------------------------------------------------------------------
def _session_of(session, fallback):
    """'auto' -> the definition's own session; None -> stay in the default
    session (the GUI's '01' entry); an int -> that session."""
    if session == "auto":
        return fallback
    if session is None:
        return None
    s = int(session)
    return None if s == 0x01 else s


def read_groups(dids, did_defs, session="auto"):
    """DirectConfigTab._read_groups: {session or None: [did, ...]}."""
    groups = {}
    for d in dids:
        dd = did_defs.get(d)
        s = _session_of(session, B.first_session(dd.rd if dd else ""))
        groups.setdefault(s, []).append(d)
    return groups


def cfg_read(link, dids, did_defs, session="auto", level=None, report=None,
             cancel=None):
    """DirectConfigTab.read_module.

    Groups the DIDs by the session their definition asks for, reads each group,
    then retries the ones that were refused without SecurityAccess using the
    session and level the definition publishes for WRITING (an IPMA needs
    10 03 + 27 03 even to read its config). Leaves the module in the default
    session.
    """
    groups = read_groups(dids, did_defs, session)
    lvl = None if level in (None, "auto", "none") else int(level)
    out = {}
    stopped = False
    link.wake()
    link.ident(("F111",))
    for s in sorted(groups, key=lambda x: (x is not None, x or 0)):
        if s is not None:
            link.session(s)
            link.start_keepalive()
        if lvl:
            link.unlock(lvl)
        for d in groups[s]:
            if cancel is not None and cancel.is_set():
                stopped = True
                break
            p, err = link.read(d)
            out[d] = (p, err)
            _emit(report, {"kind": "cfg", "did": d, "hex": p, "error": err})
            print(f"   {d:04X}: {hx(p) if p is not None else err}")
        if stopped:
            break
    retry = [d for d, (p, _) in out.items() if p is None and not lvl
             and did_defs.get(d) is not None and did_defs[d].wr_sec]
    if retry and not stopped:
        dd0 = did_defs[retry[0]]
        s = B.first_session(dd0.wr) or 0x03
        seed = B.ford_level_to_seed(dd0.wr_sec) or 0x03
        print(f"   {len(retry)} DID(s) refused -> session {s:02X} + 27 {seed:02X} "
              "and retry")
        try:
            link.session(s)
            link.start_keepalive()
            link.unlock(seed)
            for d in retry:
                p, err = link.read(d)
                out[d] = (p, err)
                _emit(report, {"kind": "cfg", "did": d, "hex": p, "error": err})
                print(f"   {d:04X}: {hx(p) if p is not None else err}")
        except B.OpError as e:
            print(f"   unlock failed: {e}")
        groups.setdefault(s, [])
    link.stop_keepalive()
    if any(s is not None for s in groups):
        link.session(0x01)
    return {"values": out, "hw": link.hw, "stopped": stopped}


def cfg_plan(changed, orig, did_defs, session="auto", level="auto"):
    """DirectConfigTab.write_module's plan: groups of (session, unlock level).

    Returns (plan, warnings). `plan` keeps the GUI's insertion order, which is
    the order the writes go out in.
    """
    warnings = []
    missing = [d for d in changed if d not in orig]
    if missing:
        warnings.append(f"{len(missing)} DID(s) were not read from this module "
                        "first (values come from a file).")
    for d, p in changed.items():
        dd = did_defs.get(d)
        if dd and dd.size and len(p) != dd.size:
            warnings.append(f"DID {d:04X}: length {len(p)} != definition {dd.size}!")
    plan = {}
    for d, p in sorted(changed.items()):
        dd = did_defs.get(d)
        if session == "auto":
            s = (B.first_session(dd.wr) if dd and dd.wr else 0x03) or 0x03
        elif session is None:
            s = None
        else:
            s = int(session)
        lv = (B.ford_level_to_seed(dd.wr_sec) if dd else None) if level == "auto" \
            else level
        plan.setdefault((s, lv), []).append((d, p))
    return plan, warnings


def cfg_write(link, plan, report=None):
    """DirectConfigTab.write_module: per group session + unlock, then 2E and a
    read-back per DID. Leaves the module in the default session."""
    out = {}
    link.wake()
    link.ident(("F111",))
    for (s, lv), items in plan.items():
        link.session(s)
        link.start_keepalive()
        if lv:
            link.unlock(lv)
        for d, p in items:
            ok, resp = link.write(d, p)
            rb, err = link.read(d)
            out[d] = (ok, resp, rb)
            _emit(report, {"kind": "cfgw", "did": d, "ok": ok, "reply": resp,
                           "readback": rb, "match": rb == p})
            print(f"   {'OK  ' if ok else 'FAIL'} 2E {d:04X} {hx(p)}  -> {resp}; "
                  f"read-back {hx(rb) if rb is not None else err}"
                  + ("  ok" if rb == p else "  MISMATCH" if ok else ""))
        link.stop_keepalive()
    link.session(0x01)
    return out


# --------------------------------------------------------------------------
# Central Car Configuration (CentralConfigTab + the memread/memwrite CLI path)
# --------------------------------------------------------------------------
CCC_LENGTH = D.CCC_LEN


def sbl_facts(profile, hw, sbl=None, sbl_dirs=None, sw=()):
    """The SBL the CLI would load for this module, chosen by `resolve_sbl` and
    the profile's own rules. Reads files only — nothing is sent to the bus."""
    args = SimpleNamespace(sbl=sbl)
    dirs = [vf.SBL_DIR, vf.HERE] if sbl_dirs is None else list(sbl_dirs)
    path, name, reason = vf.resolve_sbl(profile, hw or "", args, dirs, sw)
    v = Vbf(path)
    if v.call is None:
        raise B.OpError(f"{path}: SBL VBF has no `call` address")
    if v.check():
        raise B.OpError(f"{path}: SBL integrity failure")
    return {"name": name, "path": path, "call": v.call, "reason": reason,
            "blocks": [[b["start"], b["length"]] for b in v.wire_blocks(False)]}


def ccc_locate(link, profile, addr=None, sbl=None, sbl_dirs=None):
    """CentralConfigTab._resolve_addr plus the SBL selection.

    F111 first (the erase length depends on it), then DID D12B unless an
    address was given. Default-session reads only: no session change, no
    unlock, nothing written, and no SBL loaded.
    """
    link.wake()
    hw = B.text(link.read(0xF111)[0])
    if addr is not None:
        print(f"   CCC address 0x{addr:08X} (manual); F111 {hw}")
    else:
        p, err = link.read(0xD12B)
        if p is None or len(p) < 2:
            print(f"   D12B not readable ({err}); using 0x00008000")
            addr = 0x8000
        else:
            addr = int.from_bytes(p[:4], "big")
            print(f"   D12B -> CCC address 0x{addr:08X}; F111 {hw}")
    return {"addr": addr, "hw": hw,
            "eraseLen": B.ccc_erase_len(profile, hw),
            "sbl": sbl_facts(profile, hw, sbl=sbl, sbl_dirs=sbl_dirs)}


def mem_args(cmd, target, locate, **over):
    """An argparse namespace for `memread`/`memwrite` carrying the CLI's own
    defaults, so the shared SBL preamble cannot drift from the command line.

    The SBL is passed by path: `ccc_locate` already announced exactly which
    file (and therefore which 34 blocks) the write may use, and re-resolving it
    inside the preamble could pick another one.
    """
    base = (["memread", target.short, "--addr", "0", "--length", "0x200",
             "-o", "-", "--yes"] if cmd == "memread" else
            ["memwrite", target.short, "--addr", "0", "-i", "-", "--yes"])
    a = vf.build_parser().parse_args(base)
    a.iface = target.iface
    a.rxid = target.rxid
    a.addr = locate["addr"]
    a.hw = locate["hw"] or None
    a.sbl = locate["sbl"]["path"]
    for k, v in over.items():
        setattr(a, k, v)
    return a


def _stage(report, stage, done=None, total=None):
    _emit(report, {"kind": "progress", "stage": stage, "done": done,
                   "total": total})


@contextlib.contextmanager
def _capture_ecu(out):
    """Keep a handle on the Ecu that `_open_sbl_session` builds.

    The preamble owns the socket and raises before returning it, so a refused
    unlock or a dead SBL would otherwise leave the module in programmingSession
    with nobody to reset it — the CLI relies on the S3 timeout instead. Ops run
    one at a time in both front ends and the original is restored in `finally`.
    """
    orig = vf.Ecu

    def rec(*a, **k):
        e = orig(*a, **k)
        out.append(e)
        return e

    vf.Ecu = rec
    try:
        yield
    finally:
        vf.Ecu = orig


def _mem_finally(report, args, ecu, ka, quiet, logf, made):
    """The `finally` of do_memread / do_memwrite: stop the keepalive, restore
    the bus, reset the module, close the log. Also resets (and releases) the
    socket of a preamble that raised before it could hand the Ecu over."""
    if ka:
        ka.stop()
    if quiet:
        quiet.restore()
    live = ecu if ecu is not None else (made[-1] if made else None)
    if live is not None and not getattr(args, "no_reset", False):
        _stage(report, "reset")
        try:
            live.req("1101", timeout=8.0, what="11 01 ECUReset")
        except Exception:       # noqa: BLE001
            pass
    if ecu is None and made:
        try:
            made[-1].s.close()
        except Exception:       # noqa: BLE001
            pass
    if logf:
        logf.close()


def ccc_read(target, locate, report=None, cancel=None, length=CCC_LENGTH,
             **over):
    """CentralConfigTab.read_module, i.e. `memread --length 0x200`:
    _open_sbl_session, one 35 RequestUpload, reset in `finally`."""
    args = mem_args("memread", target, locate, length=length, **over)
    addr = args.addr
    print("=" * 72)
    print(f"MEMREAD  {target.name}  0x{addr:08X} +0x{length:X}")
    print("=" * 72)
    _check(cancel)
    ecu = ka = quiet = logf = None
    made = []
    data = None
    try:
        _stage(report, "session")
        with _capture_ecu(made):
            ecu, ka, quiet, logf = vf._open_sbl_session(target.profile, args,
                                                        need_secret=True)
        _stage(report, "sbl", 1, 1)
        _check(cancel)
        print(f"\n== read 0x{addr:08X} +0x{length:X} ==")
        _stage(report, "read", 0, length)
        data = upload_block(ecu, addr, length, addr_len_fmt=args.addr_len_fmt,
                            progress_interval=args.progress_interval,
                            tag="read")
        _stage(report, "read", len(data), length)
    finally:
        _mem_finally(report, args, ecu, ka, quiet, logf, made)
    print("\n*** MEMREAD DONE ***")
    return data


def ccc_write_plan(target, locate, orig, image, from_txid=None):
    """CentralConfigTab.write_module's refusals, before any bus access.

    Same order as the GUI: an inconsistent image, then an image belonging to
    another module, then nothing to write, then an unknown F111.
    """
    probs = D.ccc_check(image)
    if probs:
        raise B.OpError("refusing to write an inconsistent CCC: "
                        + "; ".join(probs))
    if from_txid is not None and from_txid != target.txid:
        raise B.OpError(f"this CCC was read from module 0x{from_txid:03X}, but "
                        f"{target.name} is selected. Select the module it came "
                        "from.")
    base = orig or b""
    diff = [i for i in range(len(image)) if base[i:i + 1] != image[i:i + 1]]
    if not diff:
        raise B.OpError("nothing changed — nothing to write.")
    if not locate.get("hw"):
        raise B.OpError(f"F111 of {target.name} is unknown, so the erase length "
                        "cannot be chosen. Nothing written.")
    return {"locate": locate, "image": image,
            "diff": [{"offset": i,
                      "f106": i - D.F106_BASE if i >= D.F106_BASE else None,
                      "old": base[i] if i < len(base) else None,
                      "new": image[i]} for i in diff]}


def ccc_write(target, plan, report=None, cancel=None, no_verify=False, **over):
    """CentralConfigTab.write_module, i.e. one `memwrite`: _open_sbl_session,
    31 01 FF00 erase, 34/36/37 download, 31 01 0304 verify, reset in `finally`.

    Stop is honoured up to the erase. From the erase to the reset it is
    ignored: the region is blank by then and the module must be left with a
    complete image and a reset, exactly as the CLI leaves it.
    """
    locate = plan["locate"]
    data = bytes(plan["image"])
    args = mem_args("memwrite", target, locate, erase_len=locate["eraseLen"],
                    no_verify=no_verify, **over)
    addr, length = args.addr, len(data)
    erase_len = args.erase_len
    print("=" * 72)
    print(f"MEMWRITE  {target.name}  {length} bytes -> 0x{addr:08X}")
    print("=" * 72)
    print("   PLAN: load+run SBL, 31 01 FF00 erase "
          f"0x{erase_len:X}, 34 download 0x{length:X}, "
          + ("31 01 0304 verify, " if not args.no_verify else "")
          + "11 01 reset.")
    _check(cancel)
    ecu = ka = quiet = logf = None
    made = []
    try:
        _stage(report, "session")
        with _capture_ecu(made):
            ecu, ka, quiet, logf = vf._open_sbl_session(target.profile, args,
                                                        need_secret=True)
        _stage(report, "sbl", 1, 1)
        _check(cancel)                 # last point where Stop is still safe
        if not args.no_erase:
            print(f"\n== erase 0x{addr:08X} +0x{erase_len:X} ==")
            _stage(report, "erase")
            erase_region(ecu, addr, erase_len,
                         erase_timeout=args.erase_timeout)
        print(f"\n== write 0x{addr:08X} +0x{length:X} ==")
        _stage(report, "write", 0, length)
        download_raw_block(ecu, addr, data, addr_len_fmt=args.addr_len_fmt,
                           progress_interval=args.progress_interval,
                           tag="write")
        _stage(report, "write", length, length)
        if not args.no_verify:
            print("\n== verify (31 01 0304) ==")
            _stage(report, "verify")
            verify_routine(ecu, erase_timeout=args.erase_timeout)
    finally:
        _mem_finally(report, args, ecu, ka, quiet, logf, made)
    print("\n*** MEMWRITE DONE ***")
    return {"ok": True}


def ccc_set_field(image, block, f, value, form="raw"):
    """CentralConfigTab.set_payload: edit one block field, fix the checksum."""
    payload = image[block.offset:block.offset + block.length]
    new = set_field(f, payload, value, form)
    img = bytearray(image)
    img[block.offset:block.offset + block.length] = new
    return D.ccc_fix_checksum(bytes(img)) if len(img) == D.CCC_LEN else bytes(img)


def ccc_set_bytes(image, offset, data):
    """CentralConfigTab.edit_raw: raw image bytes, with the GUI's refusals."""
    if not 0 <= offset < len(image):
        raise ValueError(f"offset {offset} outside the {len(image)}-byte image")
    if offset + len(data) > len(image):
        raise ValueError("value runs past the end of the image")
    if offset <= D.CCC_CHECKSUM_OFF < offset + len(data):
        raise ValueError("byte 257 (F106[1]) is the checksum; it is recomputed "
                         "automatically")
    img = bytearray(image)
    img[offset:offset + len(data)] = data
    return D.ccc_fix_checksum(bytes(img)) if len(img) == D.CCC_LEN else bytes(img)
