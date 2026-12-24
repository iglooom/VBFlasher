"""JSON entry point for the browser worker: one blocking call per operation.

`call(op, args_json) -> result_json`. Everything is JSON-safe: bytes are
upper-case hex strings without spaces, DIDs / addresses / lengths are integers,
a missing value is null and a module is `{txid, rxid?}`. The real work is done
by `gui_ops`, which is the desktop GUI's own code, so the browser and the
desktop issue the same requests in the same order.

Errors are raised as `gui_backend.OpError` (bad argument / refusal),
`SystemExit` (the CLI's own aborts) or `gui_ops.Cancelled`; the worker maps
those to the contract's error codes. Nothing here imports Qt, touches
/sys/class/net or prints a secret.

`call()` also runs under plain CPython, which is how the tests drive it.
"""
import json
import pathlib
import time

import defs as D
import ecu_db
import vbf_fetch
import gui_backend as B
import gui_ops as G
import vbf
import vbflasher as vf

BUSES = ("HS-CAN", "MS-CAN", "I-CAN")

# Re-exported so the worker can catch it without importing gui_ops itself.
Cancelled = G.Cancelled
OpError = B.OpError

_host = {"emit": None, "cancel": None}
_defs = None                      # defs.Defs once defs_open ran
_loaded = {"id": None, "dids": {}}        # the definition cfg_load last opened


# --------------------------------------------------------------------------
# host plumbing
# --------------------------------------------------------------------------
def _make_flag():
    """A cancel flag that yields to the event loop when it waits.

    In the worker that must be the cooperative Event (one OS thread, so a
    blocking threading.Event would also block the `stop` message); under plain
    CPython the stock one is right.
    """
    try:
        import pyodide                      # noqa: F401
        import web_shim
        return web_shim.Event()
    except ImportError:
        import threading
        return threading.Event()


def set_host(emit=None, open_log=None, cancel=None):
    """Install the page callbacks. `emit(json_str)` carries progress events;
    `open_log(tag, name)` is the per-Link trace sink; `cancel` overrides the
    flag object (the worker passes its cooperative Event)."""
    if emit is not None:
        _host["emit"] = emit
    if open_log is not None:
        B.open_log = open_log
        vf.open_run_log = lambda args, name, op, header="": open_log("run", op)
    _host["cancel"] = cancel if cancel is not None else _make_flag()
    return True


def cancel():
    """Stop: set by the worker outside the job queue."""
    if _host["cancel"] is not None:
        _host["cancel"].set()
    return True


def _flag():
    if _host["cancel"] is None:
        _host["cancel"] = _make_flag()
    return _host["cancel"]


def _emit(event):
    if _host["emit"] is not None:
        _host["emit"](json.dumps(event))


# --------------------------------------------------------------------------
# argument validation
# --------------------------------------------------------------------------
def _get(args, key, default=None, required=False):
    if key not in args or args[key] is None:
        if required:
            raise B.OpError(f"{key} is required")
        return default
    return args[key]


def _int(v, name, lo=None, hi=None):
    if isinstance(v, bool) or not isinstance(v, int):
        if isinstance(v, str):
            try:
                v = int(v, 0) if v.lower().startswith("0x") else int(v)
            except ValueError:
                raise B.OpError(f"{name}: {v!r} is not a number")
        else:
            raise B.OpError(f"{name}: {v!r} is not a number")
    if lo is not None and v < lo or hi is not None and v > hi:
        raise B.OpError(f"{name}: {v} is outside {lo}..{hi}")
    return v


def _hexbytes(v, name, length=None, allow_empty=False):
    if not isinstance(v, str):
        raise B.OpError(f"{name}: expected a hex string, got {type(v).__name__}")
    s = v.replace(" ", "").replace(":", "")
    if s.lower().startswith("0x"):
        s = s[2:]
    if not s and not allow_empty:
        raise B.OpError(f"{name}: empty")
    if len(s) % 2:
        raise B.OpError(f"{name}: {v!r} has an odd number of hex digits")
    if any(c not in "0123456789abcdefABCDEF" for c in s):
        raise B.OpError(f"{name}: {v!r} is not hex")
    out = bytes.fromhex(s)
    if length is not None and len(out) != length:
        raise B.OpError(f"{name}: {len(out)} byte(s), expected {length}")
    return out


def _hx(b):
    return b.hex().upper() if b is not None else None


def _did(v, name="did"):
    return _int(v, name, 0, 0xFFFF)


def _dids(v, name="dids"):
    if not isinstance(v, (list, tuple)) or not v:
        raise B.OpError(f"{name}: expected a non-empty list of DIDs")
    return [_did(d, name) for d in v]


def _session(v, name="session"):
    if v is None or v == "auto":
        return v
    return _int(v, name, 0, 0xFF)


def _level(v, name="level"):
    if v is None or v == "auto":
        return v
    return _int(v, name, 1, 0xFF)


def _target(m, name="module"):
    if not isinstance(m, dict):
        raise B.OpError(f"{name}: expected {{txid, rxid?}}")
    txid = _int(_get(m, "txid", required=True), f"{name}.txid", 0, 0x7FF)
    prof = ecu_db.get_profile(txid)
    rxid = m.get("rxid")
    if rxid is not None:
        rxid = _int(rxid, f"{name}.rxid", 0, 0x7FF)
    bus = prof.bus if prof else BUSES[0]
    return B.Target(txid, bus, prof, rxid)


def _profiled(m, name="module"):
    """A target that MUST be a registered profile (secrets, SBL, erase length)."""
    t = _target(m, name)
    if t.profile is None:
        raise B.OpError(f"unknown module 0x{t.txid:03X}: no profile in ecu_db, "
                        "so its bus, secret and SBL are unknown")
    return t


def _link(t, tag):
    return B.Link(t, tag)


def _db():
    if _defs is None or not _defs.ok:
        raise B.OpError("the definitions database is not loaded yet "
                        "(run defs_load first)")
    return _defs


def _def_dids(def_id):
    """{did: DidDef} for a definition id, cached like the GUI's load_def."""
    def_id = _int(def_id, "defId")
    if _loaded["id"] != def_id:
        rows = _db().dids(def_id)
        if not rows:
            raise B.OpError(f"definition {def_id} has no DIDs (unknown id?)")
        _loaded["id"], _loaded["dids"] = def_id, rows
    return _loaded["dids"]


def _field(dd, i):
    fl = G.sorted_fields(dd)
    i = _int(i, "field", 0, len(fl) - 1)
    return fl[i]


# --------------------------------------------------------------------------
# modules, identity, scan
# --------------------------------------------------------------------------
def op_modules(a):
    return {"modules": G.module_list()}


def op_defs_open(a):
    global _defs
    path = _get(a, "path", str(D.DEFS_DB))
    _defs = D.Defs(path)
    if not _defs.ok:
        raise B.OpError(f"{path}: no definitions database there")
    _loaded["id"], _loaded["dids"] = None, {}
    return {"meta": _defs.meta()}


def _ident_text(res):
    return {d: (B.text(res.get(d)) or None) for d in G.IDENT_DIDS}


# Wording of vbflasher.read_identity, minus the DID number the page shows itself.
IDENT_LABELS = {
    "F188": "Application software", "F120": "Application software #2",
    "F124": "Calibration", "F125": "Calibration #2",
    "F108": "Signal configuration", "F10A": "ECU cal-config part",
    "F111": "Hardware (core assembly)", "F113": "Assembly part",
    "F110": "Diagnostic spec", "F1E0": "PDX part", "F18C": "ECU serial",
    "F17F": "Ford ESN", "F190": "VIN", "F191": "Extended hardware",
}


def _ident_full(t):
    """Every identity DID of the profile, with the reason where one is blank."""
    own = t.profile.ident_dids if t.profile else ()
    dids = list(dict.fromkeys(tuple(own) + tuple(G.IDENT_DIDS)))
    info, raw, answered = [], {}, False
    with _link(t, "ident") as ln:
        awake = ln.wake(tries=8, timeout=0.5) is not None
        for d in dids:
            if _flag().is_set():
                raise G.Cancelled("stopped")
            p, err = ln.read(int(d, 16), timeout=1.5)
            answered = answered or err != "no response"
            if not awake and not answered:
                break                       # silent: do not wait for every DID
            raw[d] = p
            txt = B.text(p) if p else None
            if txt and not txt.isprintable():
                txt = p.hex(" ").upper()
            info.append({"did": d, "label": IDENT_LABELS.get(d, "DID " + d),
                         "value": txt or None, "error": err})
    if not answered:
        return {"present": False, "dids": {}, "info": [], "definition": None}
    ids = _ident_text(raw)
    return {"present": True, "dids": ids, "info": info,
            "definition": _definition_label(t.txid, ids["F110"], ids.get("F188"))}


def op_ident(a):
    t = _target(_get(a, "module", required=True))
    if a.get("full"):
        return _ident_full(t)
    with _link(t, "ident") as ln:
        res = G.ident(ln)
    return {"present": any(res.values()), "dids": _ident_text(res)}


def _definition_label(txid, f110, f188=None):
    if _defs is None or not _defs.ok:
        return None
    cands = _defs.candidates(txid, f110, f188=f188)
    return cands[0].label() if cands else None


def op_scan(a):
    txids = [_int(t, "txids", 0, 0x7FF)
             for t in _get(a, "txids", sorted(ecu_db.ECUS))]
    flag = _flag()

    def report(ev):
        dids = _ident_text(ev["dids"]) if ev.get("dids") else None
        _emit({"kind": "scan", "txid": ev["txid"], "present": ev["present"],
               "dids": dids,
               "definition": _definition_label(ev["txid"],
                                               (dids or {}).get("F110"),
                                               (dids or {}).get("F188"))})

    res = G.scan(lambda tx: _link(_target({"txid": tx}), "ident"), txids,
                 report=report, cancel=flag)
    return res


def op_reset(a):
    t = _target(_get(a, "module", required=True))
    mode = _int(_get(a, "mode", 1), "mode", 0, 0xFF)
    with _link(t, "reset") as ln:
        ln.wake()
        ok = ln.reset(mode)
    return {"ok": bool(ok)}


# --------------------------------------------------------------------------
# DTCs
# --------------------------------------------------------------------------
def _dtc_rows(txid, dtcs):
    out = []
    for dtc, st in dtcs or []:
        text = _defs.dtc_text(txid, dtc) if (_defs and _defs.ok) else None
        out.append({"raw": dtc, "code": vbf.dtc_code(dtc), "status": st,
                    "statusText": vbf.dtc_status_str(st),
                    "actual": vbf.dtc_is_actual(st), "text": text})
    return out


def op_dtc_read(a):
    t = _target(_get(a, "module", required=True))
    mask = _int(_get(a, "mask", 0xFF), "mask", 0, 0xFF)
    with _link(t, "dtc") as ln:
        dtcs, avail = G.read_dtcs(ln, mask)
    return {"avail": avail, "dtcs": _dtc_rows(t.txid, dtcs)}


def op_dtc_scan(a):
    txids = [_int(x, "txids", 0, 0x7FF)
             for x in _get(a, "txids", sorted(ecu_db.ECUS))]
    mask = _int(_get(a, "mask", 0xFF), "mask", 0, 0xFF)

    def report(ev):
        tx = ev["txid"]
        prof = ecu_db.get_profile(tx)
        _emit({"kind": "dtc", "txid": tx,
               "short": (prof.aliases[0] if prof and prof.aliases
                         else f"0x{tx:03X}"),
               "dtcs": _dtc_rows(tx, ev["dtcs"]) if ev["dtcs"] is not None
               else None,
               "error": ev.get("error")})

    return G.scan_dtcs(lambda tx: _link(_target({"txid": tx}), "dtcscan"),
                       txids, mask, report=report, cancel=_flag())


def op_dtc_clear(a):
    t = _target(_get(a, "module", required=True))
    with _link(t, "cleardtc") as ln:
        ok = G.clear_dtcs(ln)
    return {"ok": bool(ok), "reply": "54" if ok else None}


def op_dtc_clear_all(a):
    buses = _get(a, "buses", required=True)
    if not isinstance(buses, (list, tuple)) or not buses:
        raise B.OpError("buses: expected a non-empty list of bus names")
    for b in buses:
        if b not in BUSES:
            raise B.OpError(f"unknown bus {b!r}; expected one of "
                            + ", ".join(BUSES))
    return {"sent": G.clear_dtcs_all(list(buses))}


# --------------------------------------------------------------------------
# raw DIDs
# --------------------------------------------------------------------------
def _did_event(ev):
    did, p = ev["did"], ev["hex"]
    dd = _loaded["dids"].get(did)
    display = None
    if p is not None and dd and len(dd.fields) == 1 and dd.fields[0].fits(len(p)):
        display = dd.fields[0].display(p)
    _emit({"kind": "did", "did": did, "hex": _hx(p), "error": ev.get("error"),
           "ascii": ("".join(chr(c) if 0x20 <= c < 0x7F else "." for c in p)
                     if p is not None else None),
           "name": dd.name if dd else None, "display": display})


def op_did_read(a):
    t = _target(_get(a, "module", required=True))
    dids = _dids(_get(a, "dids", required=True))
    sess = _session(_get(a, "session"))
    lvl = _level(_get(a, "level"))
    with _link(t, "readdid") as ln:
        res = G.read_dids(ln, dids, session=None if sess == "auto" else sess,
                          level=None if lvl == "auto" else lvl,
                          report=_did_event, cancel=_flag())
    return res


def op_did_write(a):
    t = _target(_get(a, "module", required=True))
    did = _did(_get(a, "did", required=True))
    data = _hexbytes(_get(a, "hex", required=True), "hex")
    sess = _session(_get(a, "session"))
    lvl = _level(_get(a, "level"))
    with _link(t, "writedid") as ln:
        res = G.write_did(ln, did, data,
                          session=None if sess == "auto" else sess,
                          level=None if lvl == "auto" else lvl,
                          report=_did_event)
    return {"ok": res["ok"], "reply": res["reply"], "before": _hx(res["before"]),
            "after": _hx(res["after"]), "match": res["match"]}


def op_did_poll(a):
    t = _target(_get(a, "module", required=True))
    dids = _dids(_get(a, "dids", required=True))
    sess = _session(_get(a, "session"))
    lvl = _level(_get(a, "level"))
    interval = float(_get(a, "interval", 1.0))
    if interval < 0:
        raise B.OpError("interval: must not be negative")
    until = _get(a, "until")
    until = _hexbytes(until, "until") if until else None
    with _link(t, "poll") as ln:
        return G.poll_dids(ln, dids, session=None if sess == "auto" else sess,
                           level=None if lvl == "auto" else lvl,
                           interval=interval,
                           changes=bool(_get(a, "changes", True)),
                           until=until, report=_did_event, cancel=_flag())


# --------------------------------------------------------------------------
# module configuration
# --------------------------------------------------------------------------
def _mod_rows(mods):
    return {"definitions": [{"id": m.id, "label": m.label(), "spec": m.spec,
                             "model": m.model, "year": m.model_year,
                             "match": m.match, "didCount": m.did_count,
                             "configCount": m.config_count} for m in mods]}


def op_cfg_candidates(a):
    txid = _get(a, "txid")
    return _mod_rows(_db().candidates(
        _int(txid, "txid", 0, 0x7FF) if txid is not None else None,
        _get(a, "f110"), _get(a, "model"), _get(a, "year"), _get(a, "f188")))


def op_cfg_search(a):
    text = _get(a, "text", required=True)
    if not str(text).strip():
        raise B.OpError("text: empty search")
    txid = _get(a, "txid")
    txid = _int(txid, "txid", 0, 0x7FF) if txid is not None else None
    db = _db()
    return _mod_rows(db.search(text, txid) or db.search(text))


def _field_rows(dd):
    out = []
    for i, f in enumerate(G.sorted_fields(dd)):
        out.append({"i": i, "name": f.name, "type": f.type,
                    "position": f.position(dd.size or 0), "units": f.units,
                    "editable": bool(dd.writable),
                    "enum": [[v, lab] for v, lab in f.enum] or None,
                    "desc": " · ".join(x for x in (f.key, f.desc) if x) or None})
    return out


def op_cfg_load(a):
    rows = _def_dids(_get(a, "defId", required=True))
    out = []
    for did in sorted(rows):
        dd = rows[did]
        out.append({"did": did, "name": dd.name, "size": dd.size,
                    "type": dd.did_type, "writable": dd.writable,
                    "config": dd.is_config, "rd": dd.rd, "wr": dd.wr,
                    "wrSec": dd.wr_sec, "fields": _field_rows(dd)})
    return {"dids": out}


def op_cfg_decode(a):
    rows = _def_dids(_get(a, "defId", required=True))
    values = _get(a, "values", required=True)
    if not isinstance(values, dict):
        raise B.OpError("values: expected {\"<did>\": \"<hex>\"}")
    out = {}
    for k, v in values.items():
        did = _did(int(k, 16) if isinstance(k, str) else k, "values key")
        dd = rows.get(did)
        if dd is None:
            raise B.OpError(f"DID {did:04X} is not in this definition")
        p = _hexbytes(v, f"values[{did:04X}]")
        out[f"{did:04X}"] = [
            {"i": i,
             "raw": f.get_raw(p) if f.fits(len(p)) and f.width <= 64 else None,
             "display": f.display(p)}
            for i, f in enumerate(G.sorted_fields(dd))]
    return out


def op_cfg_encode(a):
    rows = _def_dids(_get(a, "defId", required=True))
    did = _did(_get(a, "did", required=True))
    dd = rows.get(did)
    if dd is None:
        raise B.OpError(f"DID {did:04X} is not in this definition")
    payload = _hexbytes(_get(a, "hex", required=True), "hex")
    if dd.size and len(payload) != dd.size:
        raise B.OpError(f"hex: {len(payload)} byte(s), but DID {did:04X} is "
                        f"{dd.size}")
    f = _field(dd, _get(a, "field", required=True))
    form = _get(a, "form", "raw")
    if form not in ("raw", "text", "hex"):
        raise B.OpError(f"form: {form!r}; expected raw, text or hex")
    try:
        new = G.set_field(f, payload, _get(a, "value", required=True), form)
    except (ValueError, TypeError) as e:
        raise B.OpError(f"{f.name}: {e}")
    return {"hex": _hx(new)}


def op_cfg_read(a):
    t = _target(_get(a, "module", required=True))
    rows = _def_dids(a["defId"]) if a.get("defId") is not None else {}
    dids = _dids(_get(a, "dids", required=True))
    unknown = [d for d in dids if rows and d not in rows]
    if unknown:
        raise B.OpError("not in this definition: "
                        + ", ".join(f"{d:04X}" for d in unknown))
    sess = _session(_get(a, "session", "auto"))
    lvl = _level(_get(a, "level"))

    def report(ev):
        _emit({"kind": "cfg", "did": ev["did"], "hex": _hx(ev["hex"]),
               "error": ev.get("error")})

    with _link(t, "cfgread") as ln:
        res = G.cfg_read(ln, dids, rows, session=sess, level=lvl,
                         report=report, cancel=_flag())
    vals = res["values"]
    return {"ok": sum(1 for p, _ in vals.values() if p is not None),
            "total": len(vals), "ident": res["hw"], "stopped": res["stopped"],
            "values": {f"{d:04X}": _hx(p) for d, (p, _) in vals.items()}}


def _values(v, name):
    if not isinstance(v, dict):
        raise B.OpError(f"{name}: expected {{\"<did>\": \"<hex>\"}}")
    out = {}
    for k, val in v.items():
        did = _did(int(k, 16) if isinstance(k, str) else k, f"{name} key")
        out[did] = _hexbytes(val, f"{name}[{did:04X}]")
    return out


def op_cfg_plan(a):
    rows = _def_dids(a["defId"]) if a.get("defId") is not None else {}
    orig = _values(_get(a, "orig", {}), "orig")
    cur = _values(_get(a, "cur", required=True), "cur")
    changed = {d: p for d, p in cur.items()
               if orig.get(d) is None or orig[d] != p}
    if not changed:
        raise B.OpError("nothing changed")
    plan, warnings = G.cfg_plan(changed, orig, rows,
                                session=_session(_get(a, "session", "auto")),
                                level=_level(_get(a, "level", "auto")))
    groups = [{"session": s, "level": lv,
               "items": [{"did": d, "old": _hx(orig.get(d)), "new": _hx(p)}
                         for d, p in items]}
              for (s, lv), items in plan.items()]
    return {"groups": groups, "warnings": warnings}


def op_cfg_write(a):
    t = _target(_get(a, "module", required=True))
    plan_in = _get(a, "plan", required=True)
    groups = plan_in.get("groups") if isinstance(plan_in, dict) else None
    if not groups:
        raise B.OpError("plan: no groups to write")
    plan = {}
    for g in groups:
        s = _session(g.get("session"))
        lv = _level(g.get("level"))
        items = [(_did(it["did"]), _hexbytes(it["new"], "plan item"))
                 for it in g.get("items", [])]
        if not items:
            raise B.OpError("plan: a group has no items")
        plan[(None if s == "auto" else s, None if lv == "auto" else lv)] = items

    def report(ev):
        _emit({"kind": "cfgw", "did": ev["did"], "ok": ev["ok"],
               "reply": ev["reply"], "readback": _hx(ev["readback"]),
               "match": ev["match"]})

    with _link(t, "cfgwrite") as ln:
        out = G.cfg_write(ln, plan, report=report)
    failed = [f"{d:04X}" for d, (ok, _, rb) in out.items() if not ok]
    return {"ok": not failed, "failed": failed}


def _tmp(name):
    """defs.py reads and writes files, so the XML ops go through a scratch file
    (MEMFS in the worker, the real temp dir under CPython)."""
    import tempfile
    return pathlib.Path(tempfile.gettempdir()) / name


def op_xml_direct_save(a):
    values = _values(_get(a, "values", required=True), "values")
    tmp = _tmp("vbf_direct_out.xml")
    try:
        D.save_direct_xml(tmp, _get(a, "short", "MODULE"), values,
                          _get(a, "vin") or "NONE", _get(a, "model") or "",
                          _get(a, "year") or "")
        return {"text": tmp.read_bytes().decode()}
    finally:
        tmp.unlink(missing_ok=True)


def op_xml_direct_load(a):
    text = _get(a, "text", required=True)
    tmp = _tmp("vbf_direct_in.xml")
    tmp.write_bytes(text.encode() if isinstance(text, str) else bytes(text))
    try:
        attrs, dids = D.load_direct_xml(tmp)
    except Exception as e:              # noqa: BLE001
        raise B.OpError(f"not a UCDS Direct Configuration XML: {e}")
    finally:
        tmp.unlink(missing_ok=True)
    return {"attrs": attrs,
            "values": {f"{d:04X}": _hx(p) for d, p in dids.items()}}


# --------------------------------------------------------------------------
# Central Car Configuration
# --------------------------------------------------------------------------
def _locate_json(loc):
    return {"addr": loc["addr"], "hw": loc["hw"] or None,
            "eraseLen": loc["eraseLen"],
            "sbl": {"name": loc["sbl"]["name"], "path": loc["sbl"]["path"],
                    "call": loc["sbl"]["call"],
                    "blocks": loc["sbl"]["blocks"]}}


def _locate_arg(v):
    if not isinstance(v, dict) or "addr" not in v or "sbl" not in v:
        raise B.OpError("locate: run ccc_locate first")
    sbl = v["sbl"]
    return {"addr": _int(v["addr"], "locate.addr", 0),
            "hw": v.get("hw") or "",
            "eraseLen": _int(v.get("eraseLen", 0x400), "locate.eraseLen", 1),
            "sbl": {"name": sbl.get("name"), "path": sbl["path"],
                    "call": sbl["call"], "blocks": sbl["blocks"]}}


def op_ccc_locate(a):
    t = _profiled(_get(a, "module", required=True))
    addr = _get(a, "addr")
    with _link(t, "d12b") as ln:
        loc = G.ccc_locate(ln, t.profile,
                           addr=_int(addr, "addr", 0) if addr is not None
                           else None)
    return _locate_json(loc)


def op_ccc_read(a):
    t = _profiled(_get(a, "module", required=True))
    loc = _locate_arg(_get(a, "locate", required=True))

    def report(ev):
        _emit({"kind": "progress", "stage": ev["stage"], "done": ev["done"],
               "total": ev["total"]})

    img = G.ccc_read(t, loc, report=report, cancel=_flag(), logfile="")
    return {"image": _hx(img), "problems": D.ccc_check(img)}


def op_ccc_defs(a):
    return {"defs": [{"id": cid, "label": f"{name}   ({model} {year or ''}, {cc})",
                      "model": model, "year": year, "length": length}
                     for cid, name, model, year, cc, length, _m
                     in _db().ccc_defs()]}


def op_ccc_guess(a):
    img = _hexbytes(_get(a, "image", required=True), "image", D.CCC_LEN)
    cid, why = _db().guess_ccc(img, _get(a, "model"), _get(a, "year"))
    return {"id": cid, "reason": why}


def _ccc_fields(block):
    """The block's parameters as the GUI lists them (the CCF's record separator
    is not a parameter)."""
    return [f for f in block.fields if "Carriage return" not in f.name]


def _ccc_block(cid, no):
    for b in _db().ccc_blocks(_int(cid, "cccId")):
        if b.no == no:
            return b
    raise B.OpError(f"block {no} is not in this CCF definition")


def op_ccc_decode(a):
    cid = _int(_get(a, "cccId", required=True), "cccId")
    img = _hexbytes(_get(a, "image", required=True), "image", D.CCC_LEN)
    blocks = []
    for b in _db().ccc_blocks(cid):
        p = img[b.offset:b.offset + b.length]
        fields = []
        for i, f in enumerate(_ccc_fields(b)):
            if not f.fits(len(p)):
                continue
            fields.append({"i": i, "name": f.name, "key": f.key,
                           "position": f.position(b.length),
                           "raw": f.get_raw(p) if f.width <= 64 else None,
                           "display": f.display(p),
                           "enum": [[v, lab] for v, lab in f.enum] or None,
                           "desc": f.desc})
        blocks.append({"no": b.no, "offset": b.offset, "length": b.length,
                       "fields": fields})
    return {"blocks": blocks, "problems": D.ccc_check(img)}


def op_ccc_encode(a):
    img = _hexbytes(_get(a, "image", required=True), "image", D.CCC_LEN)
    if "offset" in a and a["offset"] is not None:
        off = _int(a["offset"], "offset", 0, D.CCC_LEN - 1)
        data = _hexbytes(_get(a, "value", required=True), "value")
        try:
            return {"image": _hx(G.ccc_set_bytes(img, off, data))}
        except ValueError as e:
            raise B.OpError(str(e))
    b = _ccc_block(_get(a, "cccId", required=True),
                   _int(_get(a, "block", required=True), "block"))
    fl = _ccc_fields(b)
    i = _int(_get(a, "field", required=True), "field", 0, len(fl) - 1)
    form = _get(a, "form", "raw")
    try:
        return {"image": _hx(G.ccc_set_field(img, b, fl[i],
                                             _get(a, "value", required=True),
                                             form))}
    except (ValueError, TypeError) as e:
        raise B.OpError(f"{fl[i].name}: {e}")


def op_ccc_plan(a):
    t = _profiled(_get(a, "module", required=True))
    loc = _locate_arg(_get(a, "locate", required=True))
    orig = _hexbytes(_get(a, "orig", required=True), "orig", allow_empty=True)
    img = _hexbytes(_get(a, "image", required=True), "image")
    from_txid = a.get("fromTxid")
    plan = G.ccc_write_plan(t, loc, orig, img,
                            from_txid=_int(from_txid, "fromTxid", 0, 0x7FF)
                            if from_txid is not None else None)
    return {"locate": _locate_json(plan["locate"]), "image": _hx(plan["image"]),
            "diff": plan["diff"]}


def op_ccc_write(a):
    t = _profiled(_get(a, "module", required=True))
    p = _get(a, "plan", required=True)
    if not isinstance(p, dict) or "image" not in p or "locate" not in p:
        raise B.OpError("plan: run ccc_plan first")
    plan = {"locate": _locate_arg(p["locate"]),
            "image": _hexbytes(p["image"], "plan.image", D.CCC_LEN)}

    def report(ev):
        _emit({"kind": "progress", "stage": ev["stage"], "done": ev["done"],
               "total": ev["total"]})

    return G.ccc_write(t, plan, report=report, cancel=_flag(),
                       no_verify=bool(a.get("noVerify")), logfile="")


def op_xml_asbuilt_save(a):
    img = _hexbytes(_get(a, "image", required=True), "image", D.CCC_LEN)
    vin = _get(a, "vin") or img[11:28].decode("latin-1", "replace")
    tmp = _tmp("vbf_asbuilt_out.xml")
    try:
        D.save_asbuilt_xml(tmp, img, vin)
        return {"text": tmp.read_bytes().decode()}
    finally:
        tmp.unlink(missing_ok=True)


def op_xml_asbuilt_load(a):
    text = _get(a, "text", required=True)
    tmp = _tmp("vbf_asbuilt_in.xml")
    tmp.write_bytes(text.encode() if isinstance(text, str) else bytes(text))
    try:
        vin, indir, img = D.load_asbuilt_xml(tmp)
    except Exception as e:              # noqa: BLE001
        raise B.OpError(f"not a UCDS As-Built XML: {e}")
    finally:
        tmp.unlink(missing_ok=True)
    if len(img) != D.CCC_LEN:
        raise B.OpError(f"As-Built CCC_DATA is {len(img)} byte(s), expected "
                        f"{D.CCC_LEN}")
    return {"vin": vin, "indir": indir, "image": _hx(img)}


def op_vbf_info(a):
    """Check a downloaded VBF: intact, and really the part that was asked for."""
    pn = _get(a, "pn", required=True)
    try:
        v = vbf_fetch.check(_get(a, "path", required=True), vbf_fetch.part_number(pn))
    except vbf_fetch.FetchError as e:
        raise B.OpError(str(e))
    return {"part": v.part, "type": v.ptype, "ecu": v.ecu, "call": v.call,
            "blocks": len(v.blocks), "payload": v.total_payload()}


OPS = {
    "vbf_info": op_vbf_info,
    "modules": op_modules, "defs_open": op_defs_open, "ident": op_ident,
    "scan": op_scan, "reset": op_reset,
    "dtc_read": op_dtc_read, "dtc_scan": op_dtc_scan,
    "dtc_clear": op_dtc_clear, "dtc_clear_all": op_dtc_clear_all,
    "did_read": op_did_read, "did_write": op_did_write, "did_poll": op_did_poll,
    "cfg_candidates": op_cfg_candidates, "cfg_search": op_cfg_search,
    "cfg_load": op_cfg_load, "cfg_decode": op_cfg_decode,
    "cfg_encode": op_cfg_encode, "cfg_read": op_cfg_read,
    "cfg_plan": op_cfg_plan, "cfg_write": op_cfg_write,
    "xml_direct_save": op_xml_direct_save,
    "xml_direct_load": op_xml_direct_load,
    "ccc_locate": op_ccc_locate, "ccc_read": op_ccc_read,
    "ccc_defs": op_ccc_defs, "ccc_guess": op_ccc_guess,
    "ccc_decode": op_ccc_decode, "ccc_encode": op_ccc_encode,
    "ccc_plan": op_ccc_plan, "ccc_write": op_ccc_write,
    "xml_asbuilt_save": op_xml_asbuilt_save,
    "xml_asbuilt_load": op_xml_asbuilt_load,
}


def call(op, args_json="{}"):
    """Run one operation. Raises OpError / SystemExit / Cancelled."""
    fn = OPS.get(op)
    if fn is None:
        raise B.OpError(f"unknown operation {op!r}; known: "
                        + ", ".join(sorted(OPS)))
    try:
        args = json.loads(args_json) if args_json else {}
    except ValueError as e:
        raise B.OpError(f"{op}: arguments are not JSON ({e})")
    if not isinstance(args, dict):
        raise B.OpError(f"{op}: arguments must be a JSON object")
    _flag().clear()
    t0 = time.time()
    res = fn(args)
    if isinstance(res, dict):
        res.setdefault("ms", int((time.time() - t0) * 1000))
    return json.dumps(res)
