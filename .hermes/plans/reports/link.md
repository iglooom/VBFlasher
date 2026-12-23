# LINK worker report — JavaScript transport, guard, worker host, staging

Role: LINK. Everything below was run on this machine; no hardware of any kind was touched
(no serial port, no USB device, no CAN interface). All bus traffic in these tests comes from the
frame-level emulator in `web/test/ecu.mjs`.

## Files created

| File | What it is |
| --- | --- |
| `web/transport/clock.mjs` | Timers that survive a hidden tab (deadline list driven by setTimeout **and**, while hidden, a MessageChannel ping chain). |
| `web/transport/isotp.mjs` | ISO-TP 11-bit over a raw CAN channel: SF/FF/CF/FC, block size, STmin, wait frames, overflow, one message at a time, `ECOMM` on failure, `undefined` on timeout. |
| `web/transport/gsusb.mjs` | gs_usb over WebUSB: DEVICE_CONFIG/BT_CONST, kernel-identical bit timing checked against the adapter's own limits, several channels on one interface, TX echo credits, error-frame counter, one-shot loss. |
| `web/transport/stn.mjs` | STN serial driver (`StnSerial` + `StnIsoTp`): baud probe, chip identification, the proven command set, `STPX` with `l:`/`DATA>`, the `r:1` fast path with 0x78 recovery, bus/module switching without reopening. |
| `web/transport/guard.mjs` | The send guard: read-only by default, grants enforced per byte, 36 bounded by the last 34, uploads separated from downloads. |
| `web/transport/adapter.mjs` | `StnAdapter`, `GsUsbAdapter`, `MockAdapter` + `connect()` — the contract's Adapter interface. |
| `web/worker/grants.mjs` | `grantFor(op, args)` / `describe(grant)`: the contract's grant table, computed in JavaScript from confirmed arguments only. |
| `web/worker/worker.mjs` | The module worker: Pyodide, the Python core mounted into `/app`, `web_api.call` through `runPythonAsync`, one op at a time, `stop` outside the queue, grants around every op, error-code mapping, `connect`/`disconnect`/`defs_load` in JavaScript, batched log/trace. |
| `web/stage.py` | Builds `web/dist` from an explicit allow-list, prints sizes, writes `version.json`, serves the build on 127.0.0.1 with correct MIME types and `Cache-Control: no-cache`. Standard library only. |
| `web/package.json`, `web/.gitignore` | `type: module`, pyodide 314.0.8; `dist/`, `node_modules`, `__pycache__/` ignored. |
| `web/test/ecu.mjs` | The emulator: paced buses, modules with 10/11/14/19/22/27/2E/31/34/35/36/37/3E, the real Ford keygen, 0x78, NRC injection, dropped replies, a gs_usb `USBDevice`, a fake STN chip behind a fake `SerialPort`, and the bench fleet the page's mock adapter uses. |
| `web/test/guard.test.mjs` | Guard and grants: an allow list and a longer deny list per operation. |
| `web/test/transport.test.mjs` | ISO-TP, gs_usb, the STN chip and the three adapters. |
| `web/test/worker.test.mjs` | The worker driven from Node against real Pyodide and the real CORE Python. |
| `web/test/stage.test.mjs` | The staged build, the test server (MIME, no-cache, path traversal) and the build running in headless Chrome. |

`web/node_modules` is a symlink to `../docs/web-poc/node_modules` (pyodide 314.0.8), as instructed.
No file outside my own list was modified. The empty `web/test/py/` placeholder was removed (CORE's
real `gui_ops.py`, `web/worker/web_api.py` and `web/worker/web_shim.py` are used instead).

## Test commands and real output

### 1. `node --test test/guard.test.mjs test/transport.test.mjs test/worker.test.mjs test/stage.test.mjs`

(run from `/home/gl/Projects/ford/VBFlasher/web`, Node v24.22.3)

Note on the runner: `node --test web/test/` does **not** work on Node 24.22 — a directory positional
is loaded as a module and fails with `Cannot find module …/web/test`. Use the file list above, or
`npm test` (`node --test test/*.test.mjs`), or bare `node --test` from `web/`, which discovers
everything under `test/` — including the non-test helpers `ecu.mjs` and the UI's `fake-worker.mjs`.

```
ℹ tests 57
ℹ suites 0
ℹ pass 57
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 22075.658144
```

Individual files (same run, trimmed):

```
# guard.test.mjs (15)
✔ default is read-only
✔ read ops open a session and one unlock level only
✔ read ops without session or level stay on the default
✔ cfg_read also opens the 10 03 / 27 03 retry
✔ did_write opens exactly the confirmed bytes
✔ cfg_write covers every group of the plan and nothing else
✔ dtc_clear is one request and dtc_clear_all is broadcast only
✔ reset opens exactly one mode
✔ ccc_read opens the SBL path and one 512-byte upload
✔ ccc_write adds erase, the 512-byte download and finalise
✔ 36 may never send more than the last 34 announced
✔ an upload opens only the data-less 36, and only after its own 35
✔ closing the grant makes the transport read-only again
✔ wrap() refuses before the transport sees anything
✔ the grant describes itself for the log

# transport.test.mjs (23)
✔ the mock modules use the real Ford keygen
✔ gs_usb bit timing matches the kernel driver and is checked against BT_CONST
✔ gs_usb reads a module, dispatches by channel and counts error frames
✔ gs_usb sends and receives long messages, with block size and STmin
✔ a keepalive never lands inside a segmented transfer
✔ gs_usb: unplug mid-transfer settles everything and reports the loss once
✔ ISO-TP rejects with ECOMM when the module sends no flow control
✔ ISO-TP honours a wait frame and refuses an overflow
✔ STN start-up works from dirty states and never sends STFAC
✔ STN refuses a plain ELM327 clone
✔ STN reports a 4 KB message size for an STN2120
✔ STN sends a long request through l:/DATA> and receives a long reply
✔ STN keeps the final answer when a read gets 0x78
✔ STN keeps listening through 0x78 on a write and stops with one space
✔ STN: a silent module times out and the next request still works
✔ STN switches module and bus without reopening the port
✔ STN: unplug mid-transfer settles and reports the loss once
✔ StnAdapter offers HS and MS only, and refuses what it cannot reach
✔ busOverride routes every module to the one bus that is wired up
✔ gs_usb adapter starts only the channel in use and stops the shared one
✔ a single-channel gs_usb adapter offers one bus only
✔ the mock adapter answers on all three buses and broadcasts
✔ the mock BCM keeps its 512-byte CCC across a write

# worker.test.mjs (15) — real Pyodide + the real CORE Python
✔ boot the worker once (1260 ms)
✔ connect reports the adapter, its buses and the request cap
✔ modules and ident run through Python and the real guard
✔ a DID write without a confirmed value is blocked, with code "blocked"
✔ dtc_read and dtc_clear: the guard opens exactly 14 FFFFFF
✔ an unknown operation fails with code "op" and no stack trace
✔ a reset outside its grant is refused by the guard
✔ stop during a poll ends it and reports it as stopped
✔ operations run one at a time, in order
✔ log and trace are batched to at most ~20 posts a second
✔ a lost adapter is reported once, outside any job
✔ disconnect leaves the worker usable
✔ the guard is closed again after success, refusal and stop
✔ the whole CCC path: locate, read, plan, write one byte, read back (7678 ms)
✔ a CCC image from another module is refused, and the guard sees nothing

# stage.test.mjs (4)
✔ stage.py builds web/dist from the allow-list
✔ a missing file on the allow-list fails the build loudly
✔ the test server serves web/dist only, with the right types
✔ the staged build runs the whole flow in headless Chrome (?mock) (12366 ms)
```

### 2. `python3 stage.py`

```
note: 5 boot loader(s) in ecu_db are not in sbl/ and are not deployed: AM5T-14D360-AB.vbf,
BM5T-14D360-BB.vbf, BM5T-14D360-CA.vbf, BM5T-14D360-CB.vbf, DM5T-14D360-CA.vbf
root            3 file(s)    13.3 KiB
app/            4 file(s)    11.9 KiB      (8 files after the UI grew; rglob picks them all up)
defs/           2 file(s)    18.1 MiB
py/            10 file(s)   427.3 KiB
pyodide/        5 file(s)    12.9 MiB
sbl/           41 file(s)   419.9 KiB
test/           1 file(s)    26.3 KiB
transport/      6 file(s)    43.3 KiB
worker/         2 file(s)    20.2 KiB
total          74 file(s)    31.9 MiB
version: d21bde8e22bc dirty 2026-12-23 20:09:31+0500
built: /home/gl/Projects/ford/VBFlasher/web/dist
```

### 3. The staged build in headless Chrome (Google Chrome 159.0.8154.112)

`stage.test.mjs` serves `web/dist` with `stage.py --serve --port 0 --no-build`, launches
`google-chrome-stable --headless=new` with a fresh profile, attaches over the DevTools protocol
(no new dependency: Node's own `WebSocket`), navigates to `index.html?mock` and drives the page's
own `app.rpc`, i.e. the real `worker/worker.mjs` loaded from the build. In one browser session it
ran and asserted, in this order:

1. `connect` → `{buses: ["HS-CAN","MS-CAN","I-CAN"], maxRequest: 4095}`
2. `scan` over 0x725/0x726/0x720/0x730 → the three mock modules answer (per-module `scan` events)
3. `dtc_read` (BCM, 1 DTC) → `dtc_clear` → `dtc_read` again (0 DTCs)
4. `did_write` DE10 = `002B` with session 3 / level 3 (real seed→key), then `did_read` reads `002B` back
5. `defs_load` → 18 MiB packed database fetched from `defs/`, checked against `defs.sqlite.gz.sha256`, unpacked and opened
6. `ccc_locate` → `addr 0x8000`, `sbl.name DV6T-14C097-AB.vbf`, `sbl.path /app/sbl/...`
7. `ccc_read` → 512-byte image (1024 hex chars)
8. `ccc_plan` with one changed byte → `diff.length === 1`
9. `ccc_write` → erase + 512-byte download + finalise
10. `ccc_read` again → the image read back equals the planned image exactly
11. guard check inside the page: `14 FFFFFF` is `blocked` with no grant, `allowed` under
    `dtc_clear`, `11 01` stays `blocked` inside that grant, `blocked` again after `close()`,
    and `22 F1 88` is always allowed
12. an operation error and a `stop` during `did_poll`, then `ident` still works
13. the request trace shows only grant-conforming `31 01 FF00 …` and `2E DE10 …` requests
14. no console/network errors other than the missing favicon

Boot (Pyodide from `pyodide/`, the Python core from `py/`) plus all of the above: 12.4 s.

## Contract deviations and additions

1. **`{type:"batch", items:[...]}` is available but off by default.** The worker coalesces log and
   trace lines inside a 50 ms tick into one `log` message per level and one `trace` message, which
   keeps the post rate at about 20/s without any new message type; `event` messages are posted
   individually (they are low-rate by construction — one per module, DID or progress interval).
   `createWorker({envelope: true})` switches to a real batch envelope. If the UI later wants it, it
   must handle `type: "batch"` by unpacking `items` — `app/rpc.js` currently logs unknown types.
2. **`{op: "hidden", args: {hidden: true|false}}`** (no id needed) tells the worker the page went to
   the background, which switches `clock.mjs` to its unthrottled ping chain. Without it the transport
   still works; a hidden tab just risks late timers after five minutes.
3. **`connect` accepts `adapter: "stn" | "gsusb" | "mock"`, `port` (index into the already permitted
   ports/devices) and `busOverride`** — as in the contract; `MockAdapter` additionally takes the
   fleet from `web/test/ecu.mjs`, which is why `test/ecu.mjs` is on the deployment allow-list.
4. **Deployment layout** follows the addendum: `py/`, `sbl/`, `pyodide/`, `defs/`. The worker finds
   its files through a candidate list (`../py/`, `../../`, `./`), so the same `worker.mjs` runs from
   `web/dist` and from the development tree. `defs.sqlite.gz` and its sha256 live in `defs/`.
5. **Five Pyodide files, not four**: `pyodide-lock.json` is fetched by `loadPyodide` at start-up even
   with no packages to install, so leaving it out would break the build on a server.
6. **`stage.py` does not hard-fail on boot loaders registered in `ecu_db` but absent from `sbl/`** —
   it prints them and leaves them out (five of them today). Every file on the real allow-list is still
   a hard error when missing, which the test proves.
7. **Guard, upload path**: the contract's table mentions `36`/`37` once; a CCC read uses `35` +
   data-less `36` + `37`, so the guard distinguishes an open upload (36 must carry no data) from an
   open download (36 is bounded by the last 34). Both were wrong in the first draft and are now tested
   in both directions.

## Known gaps

- **The STN driver has never run against the real chip in this session.** Its behaviour is pinned by
  `FakeStn`, which was written from the PoC's hardware notes (bare-CR repeat, `?`, `DATA>`, `STOPPED`,
  line-terminating CR, garbage at the wrong baud rate). Two chip facts are modelled from documentation
  rather than measurement: that `t:` above 32767 answers `?`, and that `STPX l:` answers `OUT OF MEMORY`
  above the chip's message size.
- **0x78 on a read under `r:1`**: the driver swallows the 0x78, marks that service "slow" and repeats
  the request on the listening path. Only 3E/22/19 are ever repeated (the guard's default allow list),
  so a repeat cannot change module state — but a module that answers a *different* value to the second
  read would hide the first. Needs one bench check (a BCM `19 02` with many DTCs is the natural case).
- **gs_usb on real hardware**: the bit timing for 500 k at 36 MHz matches the kernel exactly
  (prop 3, seg1 3, seg2 1, sjw 1, brp 9) and 125 k comes out as prop 6, seg1 7, seg2 2, sjw 1, brp 18.
  The 125 k values are computed, not compared with `ip -details link show` on the bench.
- **HS/I-CAN controller sharing** is implemented as "stop the other one before starting this one" and
  tested against the emulator; on the bench adapter it needs one confirmation that a stopped channel
  really releases the controller.
- **Cache Storage** for `defs.sqlite.gz` is only exercised in the browser run through the
  `caches === undefined` path in Node; the browser run fetched the database fresh (no second load).
- `MockAdapter`'s WACM has no unlock: the real 0x725 uses the CGEA 16-byte seed/HMAC-SHA1 scheme,
  which the emulator does not implement. Writes to the WACM therefore fail in the mock with an
  operation error; BCM and IPC unlock with the real Ford keygen.
- The UI's own `web/test/ui.test.mjs` and `fake-worker.mjs` were not written by me. For the record,
  `node --test` from `web/` at the time of this report gave **86 tests, 85 pass, 1 fail** at file level
  plus 11 failing UI assertions, all inside `test/fake-worker.mjs` and `test/ui.test.mjs`
  (configuration tab, central config, backups). Neither file imports anything of mine
  (`fake-worker.mjs` has no imports at all; `ui.test.mjs` never references `transport/`,
  `worker/worker.mjs` or `test/ecu.mjs`), so those failures are the UI worker's own work in progress
  and I left them untouched.

## What the parent must check on real hardware

1. **ELS27/OBDLink, read-only first**: `connect` → `ident` → `dtc_read` on a known module, then a
   module on the other bus *without* unplugging — the chip must switch bus and header in place.
2. **A read that answers 0x78** (BCM `19 02`, or a slow `22`): confirm the final answer arrives and the
   log shows `module asked for more time …; repeating the read on the listening path`.
3. **A long request** (> 64 B, e.g. a CCC write's 514-byte `36`): confirm `STPX … l:<n>` + `DATA>` and
   that `Ecu.max_request` is 2046 on an STN11xx (the log prints `adapter caps one request at …`).
4. **gs_usb**: compare `ip -details link show can0/can1` with the timing the worker logs on connect,
   and confirm that switching between HS-CAN and I-CAN stops the other channel cleanly.
5. **Unplug mid-operation** on both adapters: one `adapter-lost` message, no hang, and the page
   recovers after re-connecting.
6. **Hidden tab**: run a CCC read with the tab in the background for more than five minutes and check
   the timing in the trace (this is what `{op:"hidden"}` plus `clock.mjs` exists for).
7. **The guard on a live module**: a CCC write on the bench with a deliberately wrong address in the
   plan must be refused before anything is sent (`code: "blocked"`, nothing in the trace).
