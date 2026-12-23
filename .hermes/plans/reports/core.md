# CORE (Python) — report

Worker: CORE. Scope: `vbf.py` block cap, `gui_ops.py`, `gui_backend.py` hooks,
`web/worker/web_api.py`, `web/worker/web_shim.py`, `.tests/test_gui_ops.py`,
`.tests/test_web_api.py`. No hardware was touched: every test replaces
`vbf.open_isotp` with a fake module. No git writes. `README.md`,
`cgea_seckey.py`, `ecu_db.py`, `vbflasher.py` and `vbflasher_gui.py` are
untouched (`git diff --stat` shows only the user's own pre-existing edits in
those five).

## Files created / changed

| File | Lines | What |
|---|---|---|
| `vbf.py` | +29 | `Ecu.max_request = None` and `_cap_request()`, used by `download_blocks` and `download_raw_block`. Nothing else. |
| `gui_backend.py` | +29/-9 | Two host hooks pulled out of `Link.__init__`: `check_iface(iface)` and `open_log(tag, log_name)`. Same behaviour on Linux. |
| `gui_ops.py` | 722 (new) | Qt-free shared operations extracted from the GUI's job functions. |
| `web/worker/web_api.py` | 795 (new) | JSON entry point: 32 ops, `call()`, `set_host()`, `cancel()`. |
| `web/worker/web_shim.py` | 232 (new) | Browser host layer, adapted from `docs/web-poc/web_shim.py` to the contract. |
| `.tests/test_gui_ops.py` | 1052 (new) | Fake ECU, block cap, request sequences, CCC. |
| `.tests/test_web_api.py` | 744 (new) | Every op, validation, field codec, XML, shim. |

`docs/web-poc/` is unchanged. The Pyodide-in-Node runner lives outside the
repo at `~/.hermes/cache/scratch/pyodide-ops/run.mjs` (with `node_modules`
symlinked to `docs/web-poc/node_modules`, pyodide 314.0.8).

## 1. Block cap (`vbf.py`)

`Ecu.max_request` is a class attribute defaulting to `None`. Both download
functions call `_cap_request(ecu, chunk)` immediately after the ECU's declared
`maxNumberOfBlockLength` is parsed; with `None`, or with a cap at or above the
declared size, it returns `chunk` unchanged and prints nothing. When it bites
it prints one line:

```
      adapter caps the request at 2046 B -> 2044 payload B/transfer (ECU allows 3172)
```

A cap that leaves no room for the two header bytes raises `SystemExit`.

Proofs (`.tests/test_gui_ops.py::BlockCap`):

- `test_no_cap_is_byte_identical` — a 5120-byte block against an ECU declaring
  0x82 produces exactly `34 00 44 <addr><len>`, the 40 `36` requests generated
  by an independent reference implementation of the pre-change rule
  (`ref_transfers`: payload = declared − 2, counter wrapping at 0xFF), then
  `37`; and the string `adapter caps` never appears.
- `test_cap_above_declared_changes_nothing` — cap 4094 gives the same request
  list as `None`.
- The 104 pre-existing tests (`test_progress`, `test_flash_cli`,
  `test_ccm_flash_replay`, `test_recovery`, `test_routine`, the profile
  replays) all still pass unchanged; several of them pin exact `36` byte
  sequences, so they are the regression guard for "identical to before".
- `test_sbl_block_13214_capped_to_2046` — the real 13214-byte block 0 of
  `sbl/DV6T-14C097-AB.vbf` with the ECU declaring 3170 and the cap at 2046:
  7 transfers of 2044/2044/2044/2044/2044/2044/950, counters `1..7`, largest
  request on the wire 2046 bytes, and the reassembled region is byte-equal to
  the block.
- `test_cap_wraps_the_sequence_counter` — the same block with a 52-byte cap:
  265 transfers, counters `… 254, 255, 0, 1 …` (asserted at the wrap), image
  identical.
- `test_cap_applies_to_download_blocks_too` — all six SBL blocks through
  `download_blocks` with the 2046 cap reassemble byte-exactly.
- `test_cap_too_small_refuses`.

## 2. `gui_ops.py`

Each function names the tab it came from and keeps its request order. Taken
from `ModulesTab._scan`, `DirectConfigTab` (`suggest`, `_read_groups`,
`read_module`, `write_module`, `toggle_poll`, `load_xml`/`save_xml`,
`FieldDelegate`/`_parse_raw`), `CentralConfigTab` (`_resolve_addr`,
`read_module`, `write_module`, `edit_raw`, `set_payload`), `DidTab` and
`DtcTab`.

- Signatures: `fn(link_or_target, plain data, *, report=None, cancel=None)`.
  `report` gets one dict per step; `cancel` is anything with
  `is_set()`/`wait(timeout)`. No Qt import anywhere (`grep` verified), no
  secret printed.
- Behaviour deliberately preserved, including the surprising parts:
  `Link.session(0x01)` sends nothing, so a config read/write ends without a
  `10 01`; `Link.unlock` reads `22 F111` itself when the tab never identified
  the module (proved for `write_did`); `ModulesTab._scan` does **not** wake the
  module twice, so `scan()` calls `ln.ident()` directly rather than `ident()`.
- CCC read and write reuse `vf._open_sbl_session`, `vbf.upload_block`,
  `vbf.erase_region`, `vbf.download_raw_block`, `vbf.verify_routine` in
  `do_memread`/`do_memwrite` order, with the reset in `finally`. `mem_args()`
  builds the namespace from `vf.build_parser()` itself, so the CLI's defaults
  (`addr_len_fmt 0x44`, `sec_level 1`, `erase_timeout 60`, `sbl_settle 1.0`,
  `tp_interval 1.5`) cannot drift.
- Cancel: honoured before the session, after the SBL start and before the
  erase; from the erase to the reset it is never consulted.
- `ccc_locate` gets the SBL facts from `vf.resolve_sbl` plus the profile rules
  and `Vbf()` (file reads only — the only bus traffic is `3E 00`, `22 F111`
  and `22 D12B`).

Sequences asserted against a stateful fake module (keepalive `3E 80` filtered
out, because the keepalive thread fires on its own clock):

| Operation | Requests |
|---|---|
| config read with the refused-then-unlock retry | `3E00, 22F111, 22DE00, 22DE02, 1003, 22DE01, 1003, 2703, 2704<key>, 22DE02` |
| config read with an explicit level | `3E00, 22F111, 2701, 2702<key>, 22DE00` |
| config write with read-back | `3E00, 22F111, 1003, 2703, 2704<key>, 2EDE00AABB, 22DE00` |
| DID write | `3E00, 22DE00, 1003, 22F111, 2701, 2702<key>, 2EDE000908, 22DE00` |
| DID read | `3E00, 22DE00, 22DE09` |
| poll (changes only, 3 rounds) | `3E00, 22DE00, 22DE00, 22DE00` with one event |
| DTC read + clear | `3E00, 1902FF` / `3E00, 14FFFFFF` |
| module scan, present | `3E00` + `22` × the profile's seven ident DIDs |
| module scan, silent | `3E00, 3E00, 22F111` (two wake pokes, then the fallback) |
| CCC locate | `3E00, 22F111, 22D12B` |

CCC read, structurally (every request except the 36 bulk), BCM 0x726, DV6T SBL
from `sbl/`, address 0x8000:

```
3E00, 22F188,22F120,22F124,22F125,22F108,22F10A,22F111,22F113,22F18C,22F110,22F190,
1002, 2701, 2702<key>,
340044 40002000 0000339E, 37,   340044 4000E3B8 00000004, 37,
340044 4000E400 00000020, 37,   340044 4000E480 000000D6, 37,
340044 4000E600 000000EE, 37,   340044 4000E6F0 00000004, 37,
31010301 40002000, 3E00,
350044 00008000 00000200, 37,
1101
```

CCC write adds `3101FF00 00008000 00004000` before `340044 00008000 00000200`
and `31010304` after `37`, then `1101`. The six SBL blocks arrive byte-exact at
the module, also with `max_request = 2046`.

Faults and cancels (each asserts the module was reset and a clear error came
out):

| Injected | Result |
|---|---|
| `27 02` refused (NRC 35) | `SystemExit: aborted at 27 02 sendKey: 7F 27 35 …`, `11 01` sent, 1 reset |
| `31 01 FF00` refused | `SystemExit: aborted at write 31 01 FF00 @0x00008000 …`, reset, nothing erased |
| `36` refused mid-download | `SystemExit: write TransferData bc=2 …`, reset |
| `31 01 0304` refused | `SystemExit: aborted at 31 01 0304 checkMemory …`, reset, image is on the module |
| Stop before the erase | `gui_ops.Cancelled`, `erased == []`, buffer unchanged, reset |
| Stop during the download | ignored: image complete, `31 01 0304` sent, reset, `{"ok": True}` |

A reset after a failure *inside* `_open_sbl_session` needed one addition the
CLI does not have — see "Contract deviations".

Refusals, all before any bus access: inconsistent image (checksum, 0xFC length
byte), wrong length (`length 256 != 512`), nothing changed, image read from
another module, unknown F111, and an attempt to edit the checksum byte itself.

## 3. `gui_backend.py`

`Link.__init__` now calls two module-level hooks instead of inlining the OS
calls:

```python
def check_iface(iface):   # /sys/class/net existence + flags, raises OpError
def open_log(tag, name):  # logs/<stamp>_<tag>_<name>.log
```

Behaviour on Linux is unchanged (the bodies are the moved code verbatim). The
worker rebinds both. Nothing else in `gui_backend.py` changed.

## 4. `web/worker/web_api.py`

`call(op, args_json) -> json`, `set_host(emit, open_log=None, cancel=None)`,
`cancel()`. All 32 Python-side ops of the contract are present
(`test_every_contract_op_exists` compares the set). Arguments are validated
with messages such as:

- `hex: 'ZZ' is not hex` / `hex: 'ABC' has an odd number of hex digits`
- `image: 50 byte(s), expected 512`
- `unknown module 0x123: no profile in ecu_db, so its bus, secret and SBL are unknown`
- `module.txid is required`, `module.txid: 39321 is outside 0..2047`
- `PARAM_…: 64 does not fit 6 bit(s)` (out-of-range field value)
- `not in this definition: 0001`, `form: 'octal'; expected raw, text or hex`
- `unknown bus 'CAN0'; expected one of HS-CAN, MS-CAN, I-CAN`
- `locate: run ccc_locate first`, `plan: run ccc_plan first`

`call()` runs under plain CPython: the whole of `test_web_api.py` drives it
that way, with no Pyodide present.

## 5. `web/worker/web_shim.py`

Adapted from the PoC: bus names are the `iface`, `_raw_can` goes through
`host.broadcast(bus, id, bytes)`, `Ecu.max_request` is set from
`host.max_request()`, `host.isotp()` is awaited through `run_sync` (the
contract's `isotp` is async), `recv` treats `undefined` as a timeout, a failed
send becomes `OSError(errno.ECOMM)`, and `gui_backend.check_iface`/`open_log`
plus `vf.open_run_log` are rebound so every trace line reaches the page. The
cooperative `RLock` keyed on a contextvar is kept verbatim (plus a
`release()` fix: the owner is cleared when the count reaches zero).

## Test commands and real output

Baseline, recorded before any edit:

```
$ python3 vbflasher.py --selftest
SELFTEST: ALL PASS
$ python3 -m unittest discover -s .tests
Ran 104 tests in 1.090s
OK (skipped=1)
```

After the work:

```
$ cd /home/gl/Projects/ford/VBFlasher
$ python3 vbflasher.py --selftest
============================================================
SELFTEST: ALL PASS

$ python3 -m unittest discover -s .tests
Ran 208 tests in 5.488s
OK (skipped=1)
```

104 new tests, no regressions, the one pre-existing skip unchanged. Per file:

```
$ python3 -m unittest discover -s .tests -p "test_gui_ops.py"
Ran 51 tests in 1.035s
OK

$ python3 -m unittest discover -s .tests -p "test_web_api.py"
Ran 53 tests in 3.295s
OK
```

Every op once inside Pyodide in Node, against a JavaScript fake host
(`~/.hermes/cache/scratch/pyodide-ops/run.mjs`, `node v24.22.3`, pyodide
314.0.8 from `docs/web-poc/node_modules`):

```
$ node run.mjs
import app 243 ms, python 3.14.2
max_request installed: 2046
ok    modules            keys=modules
ok    defs_open          keys=meta
ok    ident              keys=present,dids
ok    scan               keys=present,total,stopped  events=1
ok    dtc_read           keys=avail,dtcs
ok    dtc_scan           keys=total,stopped  events=1
ok    dtc_clear          keys=ok,reply
ok    dtc_clear_all      keys=sent
ok    did_read           keys=ok,total  events=1
ok    did_write          keys=ok,reply,before,after,match  events=1
ok    did_poll           keys=rounds,stopped,reached  events=1
ok    reset              keys=ok
ok    cfg_candidates     keys=definitions
ok    cfg_search         keys=definitions
ok    cfg_load           keys=dids
ok    cfg_decode         keys=280F
ok    cfg_encode         keys=hex
ok    cfg_read           keys=ok,total,ident,stopped,values  events=1
ok    cfg_plan           keys=groups,warnings
ok    cfg_write          keys=ok,failed  events=1
ok    xml_direct_save    keys=text
ok    xml_direct_load    keys=attrs,values
ok    ccc_locate         keys=addr,hw,eraseLen,sbl
ok    ccc_read           keys=image,problems  events=5
      image identical to the module buffer: true  resets: 2  sbl call: 0x40002000
ok    ccc_defs           keys=defs
ok    ccc_guess          keys=id,reason
ok    ccc_decode         keys=blocks,problems
ok    ccc_encode         keys=image
ok    ccc_plan           keys=locate,image,diff
ok    ccc_write          keys=ok  events=7
      written image matches the plan: true  erased: [32768,16384]  verified: 1
      largest request on the wire: 2046 bytes (cap 2046)
ok    xml_asbuilt_save   keys=text
ok    xml_asbuilt_load   keys=vin,indir,image

trace lines 278, first: 18:32:17 -> 3E00   (wake 1/3)
events 19, kinds: scan,dtc,did,cfg,cfgw,progress
ALL OPS OK
```

The 37.6 MB definitions database was copied into the Pyodide filesystem and
`cfg_candidates`, `cfg_load`, `cfg_decode`, `cfg_encode`, `ccc_defs`,
`ccc_guess` and `ccc_decode` all queried it there.

### Field codec and file formats

- `test_field_round_trip_for_every_type` pulls one **real** field per
  documented `defs.py` type (`enum, uint, sint, bytes, ascii, bcd, dtc`)
  straight out of `defs/vbflasher_defs.sqlite` and round-trips it; it asserts
  all seven were found, so the test fails rather than silently skipping a type.
- `test_field_round_trip_across_a_whole_definition` does min/max on every
  scalar field of a real BCM definition (>50 fields).
- `test_cfg_encode_decode_through_the_api` encodes through `cfg_encode` and
  decodes through `cfg_decode`, and checks that the GUI's "type `0x1` in the
  Raw column" path gives the same bytes as passing the integer.
- UCDS Direct XML and As-Built XML: the API's `text` is compared
  byte-for-byte with `defs.save_direct_xml` / `defs.save_asbuilt_xml` output,
  then loaded back and compared with the input values, VIN, `INDIR_ADR`
  and `VEHICLE_ID`. Non-UCDS XML and a short `CCC_DATA` are refused.

### Keepalive lock

`test_keepalive_cannot_land_inside_a_transaction` builds a real `vbf.Ecu` with
`vbf.threading` pointing at the shim and shows that a keepalive from another
cooperative task cannot take `ecu.lock` while a transaction holds it.
`test_stock_rlock_would_not_exclude_anybody` is the paired negative control: an
`Ecu` with the stock `threading.RLock` lets the same keepalive straight in —
the Errno 70 failure from the PoC.

## Contract deviations

1. **Reset after a failure inside the shared SBL preamble.** The contract (and
   `do_memread`/`do_memwrite`) leaves a module in programmingSession when
   `_open_sbl_session` itself raises, because the `Ecu` never reaches the
   caller; the task requires an injected unlock fault to reset the module.
   `gui_ops._capture_ecu()` therefore wraps the call and temporarily records
   the `Ecu` that the preamble constructs, so `_mem_finally()` can send `11 01`
   and close the socket. It restores `vf.Ecu` in `finally` and is safe because
   ops run one at a time in both front ends. This is the only place where
   `gui_ops` rebinds anything in `vbflasher`.
2. **`ccc_locate` also returns `sbl.path`.** The contract lists
   `sbl:{name, call, blocks}`. `ccc_read`/`ccc_write` pass that exact path to
   the preamble (`--sbl`), so the SBL that was announced to the page and the
   guard is provably the one loaded; re-resolving it inside the preamble could
   pick a different file and every `34` would then be blocked.
3. **`web_shim.install` also rebinds `gui_backend.check_iface`,
   `gui_backend.open_log` and `vbflasher.open_run_log`.** The contract names
   the `vbf` patches and "gui_backend patches"; the third is needed because the
   CCC path opens its run log through `vbflasher`, and without it a CCC read
   would write into MEMFS and its trace lines would never reach the page.
4. **`set_host(emit, open_log, cancel=None)`.** One extra optional argument:
   the worker must hand in the cooperative `Event`, because a
   `threading.Event.wait()` would block the single Pyodide thread and the
   `stop` message with it. Defaults are auto-detected (`web_shim.Event` under
   Pyodide, `threading.Event` under CPython), so `set_host(emit, open_log)`
   also works.
5. **Extra result keys.** Every result carries `ms` (elapsed milliseconds);
   `cfg_read` adds `values` and `stopped`, `ccc_locate`/`ccc_plan` add the SBL
   path, `xml_asbuilt_load` adds `indir`. The contract's keys are all present.
6. **`ccc_plan` takes `fromTxid`** (optional) for "this image came from another
   module". The contract's args list omits it but names the refusal.
7. **`ccc_plan` does not require a stored backup file.** The desktop
   `write_module` refuses when `self._source is None`; in the browser the
   backup is the page's stored image, which Python cannot verify, so the gate
   is the page's (UI's) job.

## Known gaps

- **PySide6 is not installed on this host**, so the expected request sequences
  were derived from the source of the tabs (each test names the
  `vbflasher_gui.py` line range) instead of being produced by driving the real
  Qt job functions under `QT_QPA_PLATFORM=offscreen`. Two of my first guesses
  were wrong and the fake ECU caught both (the extra `22 F111` inside
  `Link.unlock`, and the double wake in `scan`); the sequences in this report
  are the corrected, code-derived ones.
- **The desktop GUI was not run.** `vbflasher_gui.py` is unchanged and still
  calls `B.Link(...)` exactly as before, but nobody has started the GUI since
  the `gui_backend` hooks landed. A 30-second smoke test on a machine with
  PySide6 would close that.
- `gui_ops` is not yet used *by* the desktop GUI (plan item "later, optional").
  Both code paths therefore still exist; the tests pin the shared one.
- `upload_block` is not capped (the contract only asks for the two download
  functions). Its `36` requests are two bytes long, so only the ECU's reply
  size matters, which the adapter does not limit.
- `dtc_clear_all` trusts the caller's bus list; the desktop equivalent first
  filters with `usable_ifaces()`, which has no meaning in the browser.
- No test covers two adapters or a bus override: that is LINK's layer.
- The emulated ECU's `0x78` handling is exercised on `31` only (three pendings
  before the SBL start). Long erase pendings are a bench matter.

## For the parent to check on real hardware

1. **Block cap on the bench BCM.** The 2046-byte cap is proven only against the
   fake and in Pyodide. The ECU must accept a `36` shorter than the
   `maxNumberOfBlockLength` it declared — that is legal UDS and the normal case
   for the last transfer of a block, but a BCM that only accepts full-size
   transfers would fail at `36` bc=2. Test SBL-load-only first
   (`memread`-style, no erase), exactly as plan step 5a says.
2. **CCC read, three images.** Browser ×2 and native ×1 must be identical
   before any write, per the plan's gate (a).
3. **The reset added after a preamble failure** (deviation 1) has never been
   sent to a real module. Verify on the bench that a deliberately wrong secret
   produces `7F 27 35` followed by `11 01` and that the module comes back.
4. **Erase length 0x4000 for DV6T** comes from `B.ccc_erase_len` and is
   unchanged, but it is the one value in the write path that a bad F111 read
   could get wrong. The refusal on an empty F111 is tested; confirm F111 reads
   correctly through the adapter before the first write.
5. **`11 01` after a CCC read.** `do_memread` resets unless `--no-reset`; the
   web path keeps that. Confirm the BCM returns on the bus afterwards (it does
   natively, but through a serial adapter the re-enumeration timing differs).
6. **Trace volume.** A CCC read produced 278 trace lines in the emulated run;
   with real timing and a full-size SBL the page will see a few hundred per
   operation. Confirm the log panel keeps up before a long poll.
