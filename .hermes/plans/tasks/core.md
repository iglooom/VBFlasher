You are an implementation worker on the project /home/gl/Projects/ford/VBFlasher (use absolute paths; work in that directory).

Read these first, in full:
1. /home/gl/Projects/ford/VBFlasher/.hermes/plans/web-contract.md  - frozen interfaces, ground rules, file ownership. Binding.
2. /home/gl/Projects/ford/VBFlasher/.hermes/plans/2026-12-23_174850-web-diagnostics-app.md  - the overall plan.
3. /home/gl/Projects/ford/VBFlasher/docs/web-app-feasibility.md and the proven code in /home/gl/Projects/ford/VBFlasher/docs/web-poc/ (read-only reference).

Hard limits (repeated because they matter): no hardware access of any kind, no git writes, edit only the files your role
owns, never modify README.md, cgea_seckey.py, ecu_db.py, vbflasher.py or vbflasher_gui.py, no new dependencies, no edits to
Hermes skills or memory. Two other workers are building the other parts right now in the same tree against the same contract,
so files you do not own may appear, change or be missing: never "fix" them, test against your own fakes.

Work test-first where practical. Run your tests for real and keep fixing until they pass. When finished, write your
report and end with a short summary. The report must list: files created/changed, exact test commands with their real
output, contract deviations, known gaps, and anything the parent must check on real hardware. Do not claim anything you
did not run.

# Your role: CORE (Python)

Deliver:

1. `vbf.py`: only the block cap from the contract (`Ecu.max_request`, used by `download_blocks` and `download_raw_block`).
   Prove that with `None` the request sequence is byte-identical to before, and that a 13214-byte block with an ECU limit of
   3170 and a cap of 2046 reassembles exactly with no request above 2046 bytes and a correct sequence counter wrap.
2. `gui_ops.py`: Qt-free shared operations extracted from the desktop GUI. Read `vbflasher_gui.py` closely
   (`ModulesTab._scan`, `DirectConfigTab` incl. `suggest`, `_read_groups`, `read_module`, `write_module`, live poll, XML load/save,
   `FieldDelegate`/`_parse_raw` for value parsing; `CentralConfigTab` incl. `_resolve_addr`, `read_module`, `write_module`, `edit_raw`,
   the vehicle/definition guess and firmware-only enum values; `DidTab`; `DtcTab`). Preserve the exact request order,
   sessions, unlock levels, retries and refusals. Functions take a `B.Link` (or a factory) and plain data and return plain data;
   they report progress through a callback and honour a cancel flag. No Qt import, no printing of secrets.
   CCC read/write must reuse `vf._open_sbl_session`, `vbf.upload_block`, `vbf.erase_region`, `vbf.download_raw_block`,
   `vbf.verify_routine` in the same order as `do_memread`/`do_memwrite`, including the reset in `finally`, so that progress stages can be
   reported. Cancelling is honoured before the erase and ignored from the erase until the reset is done.
   The SBL facts for `ccc_locate` come from the same selection code the CLI uses (`resolve_sbl`, profile rules), without bus writes.
3. `gui_backend.py`: the smallest hooks needed so `Link` works without `/sys/class/net` and with a pluggable log sink.
   Behaviour on Linux must stay the same.
4. `web/worker/web_api.py`: every Python op in the contract, JSON in/out, validation of all arguments with clear messages
   (bad hex, wrong length, unknown module, out-of-range field value). `call()` must be usable from plain CPython too.
5. `web/worker/web_shim.py`: adapted from `docs/web-poc/web_shim.py` to the contract (bus names as iface, `_raw_can` through
   `host.broadcast`, `Ecu.max_request`, `gui_backend` patches). Keep the cooperative RLock keyed on a contextvar.
6. Tests `.tests/test_gui_ops.py` and `.tests/test_web_api.py` (unittest, like the neighbours; that folder is git-ignored on purpose).
   Use a stateful fake ECU at `open_isotp` level that supports 10, 11, 14, 19 02, 22, 27 (real key check through ford_seckey /
   cgea_seckey), 2E, 31, 34, 35, 36, 37, 3E and 0x78 pending. Required cases:
   - request sequences of config read (incl. the refused-then-unlock retry), config write with read-back, DID write, poll, DTC
     read/clear equal those the current GUI code produces. Drive the real GUI job functions if PySide6 imports with
     QT_QPA_PLATFORM=offscreen; otherwise derive the expected list from the source and say so in the report.
   - CCC: locate, read, plan, write for a BCM (DV6T SBL from sbl/, addr 0x8000, erase 0x4000) with max_request 2046; faults injected at
     unlock, erase, mid-download and verify must reset the module and raise a clear error; cancel before/after the erase.
   - refusals: inconsistent CCC image, unknown F111, wrong length, nothing changed, image from another module.
   - field encode/decode round trip for every type in `defs.py` against real definitions from defs/vbflasher_defs.sqlite.
   - UCDS XML and As-Built round trips equal to `defs.py` output.
   Also run every web_api op once inside Pyodide in Node (reuse `docs/web-poc/node_modules/pyodide`, keep your runner in
   ~/.hermes/cache/scratch, not in the repo) with a fake host, to catch CPython-only code.

Finally run `python3 vbflasher.py --selftest` and `python3 -m unittest discover -s .tests` and compare with the baseline:
self-test ALL PASS, 104 tests OK (1 skipped) before your work.

Report: /home/gl/Projects/ford/VBFlasher/.hermes/plans/reports/core.md
