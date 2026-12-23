# VBFlasher web app: diagnostics and configuration — implementation plan

**Goal:** a browser app that does what the desktop GUI does for DTCs, DIDs, module configuration and the
Central Car Configuration (CCC), in Chrome/Edge with no install.
**Architecture:** static page + Web Worker. The worker runs the existing Python core in Pyodide; JavaScript owns
USB, ISO-TP and the send guard. No backend.
**Tech stack:** plain ES modules (no framework, no bundler), Pyodide 314, existing `vbf.py`, `vbflasher.py`,
`gui_backend.py`, `defs.py`, `ecu_db.py`. Web Serial (ELS27/OBDLink), WebUSB (gs_usb).
**Execution scope:** planning only. Nothing here is implemented yet.
**Constraints:** no commits or staging. `README.md`, `cgea_seckey.py`, `ecu_db.py`, `vbflasher.py` and
`vbflasher_gui.py` have uncommitted changes, so re-read them before editing. Never put keys or SBLs on a public host.

## Scope

| Desktop feature | Web app | Phase |
|---|---|---|
| Modules: scan, identity | Yes | 2 |
| DTCs: read with descriptions, scan all, clear one | Yes | 2 |
| DTCs: clear ALL (broadcast 7DF) | Yes, per connected bus | 2 |
| DIDs: raw read, write, poll | Yes | 3 |
| Module data & config: decode, edit, write, verify, XML | Yes | 4 |
| CCC: read, decode, edit, write, As-Built XML/.bin | Yes | 5 |
| Reset one module (needed after config writes) | Yes | 3 |
| Flash VBF, routines, silence, memread/memwrite, brute-force | **Not in this plan** | – |

## What is already proven

- Reads, DTCs, unlock and SBL start work in Chrome on a bench WACM through an ELS27 at 500 kbit/s.
- CCC read, erase length and write are proven natively on BCM. Not from a browser.
- `gui_backend.Link` (read, write, session, unlock, DTC) has no Qt in it and can run in the worker.

## Findings that shape the plan

1. **Block-size cap (blocks CCC on BCM).** BCM declares 3170-byte blocks and its SBL has a 13214-byte block. The
   ELS27's STN1170 sends at most about 2 KB. `download_blocks` and `download_raw_block` must use the smaller of
   the ECU's and the adapter's limit.
2. **Rules live inside Qt classes.** Read-session grouping, retry with unlock, write plan, read-back and backup are in
   `DirectConfigTab.read_module`/`write_module`; CCC address and write checks are in `CentralConfigTab`. They must be
   extracted, not copied, or the two apps will drift.
3. **Bus reach.** ELS27/OBDLink reaches HS-CAN (12 profiles) and MS-CAN (5: IPC, ACM, FCDIM, FCIM, DEATC), one at a
   time. WACM and TCU sit on the third bus in a car and need gs_usb or bench wiring. The bench ELS27 reported
   `CAN ERROR` on MS-CAN with nothing confirmed on those pins, so **MS-CAN is unproven** on it.
4. **Definitions DB** is 37.6 MB (19 MB compressed). Load on demand, store in the browser, show progress.
5. **CCC write has no read-back** in the desktop GUI by design (one SBL session, one reset); the README table still says
   it compares. The web app keeps the GUI behaviour and offers "Read again" afterwards.

## Layout

```
gui_ops.py              shared, Qt-free operations (new)
web/
  index.html  app.css
  app/       main.js, state.js, log.js, tabs/{modules,dtc,dids,config,ccc}.js
  worker/    worker.mjs, web_shim.py, web_api.py
  transport/ stn.mjs, gsusb.mjs, isotp.mjs, guard.mjs
  test/      ecu.mjs, *.test.mjs, chrome.mjs
  stage.py                assembles web/dist from an explicit file list
```

Transport files move from `docs/web-poc/`; the PoC stays until Phase 2 is accepted, then is removed.

## Safety rules (apply to every phase)

- **Guard per operation.** Default is read-only. Each write opens only what the user just confirmed, and closes in `finally`:

| Operation | Opened |
|---|---|
| Clear DTCs | `14 FFFFFF` once (functional 7DF only for "clear ALL") |
| DID write | `10 xx`, `27`, and `2E <did> <exact bytes>` for the confirmed DIDs |
| CCC read | unlock, the selected SBL's blocks and start, `35` of the exact range, `11 01` |
| CCC write | as CCC read, plus `31 01 FF00 <addr> <erase length>`, `34` of exactly 512 bytes, `31 01 0304` |

- **No write without a backup** of the values read from that module, stored in the browser and offered as a download.
- **Confirm with a diff:** old → new bytes, module, bus and F111. Default button is Cancel.
- **One job at a time.** Stop ends a poll or read. It is disabled between erase and the end of a CCC write.
- During writes: screen wake lock, leave-page warning, and refusal to start if the page is hidden.
- Every request and reply goes to a downloadable log in the same format as `logs/`.

## Phases

### Phase 1 — Foundation

**Create:** `gui_ops.py`, `web/` skeleton, `web/stage.py`, `.tests/test_gui_ops.py`.
**Modify:** `vbf.py` (block cap only).

1. Record the baseline: `python3 vbflasher.py --selftest`, `python3 -m unittest discover -s .tests`.
2. `vbf.py`: `Ecu.max_request` (default `None`); both download functions use `min(ECU, adapter)`. Without a cap the
   bytes sent must be identical to today.
3. `gui_ops.py`, taking a `Link` and plain data, returning plain data:
   `read_dids`, `plan_write`, `write_dids`, `poll_dids`, `read_dtcs`, `clear_dtcs`, `ccc_locate`, `ccc_read`,
   `ccc_write_plan`, `ccc_write`. Same order of requests as the GUI code they come from.
4. Worker API: `{id, op, args}` → `{id, event|result|error}`. Stop must bypass the job queue.
5. Transport: per-module bus selection (HS/MS preset, or gs_usb channel), `0x78`, block cap, broadcast frames, error text.
6. `stage.py` copies only listed files to `web/dist` and serves that folder on localhost, replacing today's server that
   shares the whole repo.

**Tests:** fake-ECU request logs compared with the logs of the current GUI code; BCM SBL with a 2046-byte cap reassembles
to the same image and no request exceeds the cap; guard allow and deny lists for every row above; the existing
keepalive-lock test still fails with the stock lock.
**Gate:** baseline still green; the SBL test passes on the WACM through the new transport.

### Phase 2 — Modules and DTCs (first usable release)

1. Shell: adapter connect, module picker, bus indicator, log panel, Stop.
2. Modules: scan the modules on the reachable bus; show present/silent, F111, F188, F110, VIN.
3. DTCs: code, status, description, "show not-completed", scan all, clear one, clear ALL with its own warning.
4. DTC text comes from the definitions DB: download once, then from browser storage.

**Tests:** mock ECU with `19 02` and `14`; multi-frame DTC lists over 1 KB paced at 30 ms per frame (known PCM behaviour).
**Bench gate (WACM):** the same DTCs as `vbflasher dtc WACM`; clear, re-read, compare with the native tool.

### Phase 3 — Raw DIDs and reset

1. Read a list of DIDs with optional session and unlock level; hex, ASCII and decoded value.
2. Write one DID: read before → confirm → write → read back → match or mismatch.
3. Poll: interval, changes only, stop on value; re-enter session if the module drops it.
4. Reset module (`11 01`).

**Bench gate (WACM):** read `DE00`–`DE04`; write `DE01`, read back, restore the original value, confirm natively.

### Phase 4 — Module data and configuration editor

1. Choose the definition by F110, then family (marked *verify*), then vehicle; search by spec, model, acronym.
2. Table of DIDs, expandable to fields: name, raw, value, units, position. Filter by text; show config / data / all.
   Largest definition has 1522 DIDs, so rows are rendered as they scroll into view.
3. Editors by type: list, number with scaling, ASCII, raw hex. Changed fields highlighted; revert.
4. Read shown or selected, including the automatic retry with session and unlock. Live poll.
5. Write changed DIDs with read-back, then offer a reset.
6. Load and save UCDS *Direct Configuration* XML.

**Tests:** encode/decode of every field type against `defs.py`; XML saved by the web app loads in the desktop code
and the reverse; write plan equals the desktop plan for the same edits.
**Bench gate (WACM):** toggle one option through its decoded field, verify, restore.

### Phase 5 — CCC

1. Read: address from `D12B`, SBL, 512-byte upload, checksum check, automatic backup.
2. Decode with the CCF definition; filter; edit by list or raw byte; checksum fixed automatically.
3. Load/save As-Built XML and `.bin`.
4. Write: refuse if the image is inconsistent, F111 is unknown, or it came from another module; erase length from
   `ccc_erase_len`; keep the pending image in browser storage until success so a failed write can be retried after a reload.

**Tests:** desktop fixtures give identical bytes; faults injected at erase, mid-download and finalise must leave a stored
image and a clear retry path.
**Bench gates, in order, on a bench BCM (never first in a car):**
   a. Read twice in the browser and once natively: three identical images.
   b. Write the **unchanged** image back natively, then from the browser; re-read and compare.
   c. Change one harmless option, verify, restore.
**Stop** if any read differs or the module does not return after reset.

### Phase 6 — Robustness and release

1. gs_usb from Chrome on real hardware (Windows or macOS, or this PC with the driver handed over).
2. MS-CAN through the ELS27: IPC identity and DTCs, then CCC read.
3. Hidden tab over 5 minutes, screen lock, laptop sleep, adapter unplugged, page reload during each operation.
4. Offline install (service worker), version shown in the page, update prompt.
5. Usage page; correct the CCC line in the README.

**Later, optional:** move the desktop GUI onto `gui_ops.py`. Until then a test compares both request sequences.

## Risks

| Risk | Handling |
|---|---|
| CCC write interrupted | Stored image, retry, wake lock, hidden-page refusal; stable 12 V supply |
| Smaller blocks refused by BCM | Tested first with an SBL-only load; fall back to gs_usb or a 4 KB adapter (OBDLink EX) |
| Wrong definition → wrong field meaning | Show how it was matched; raw bytes always visible; read-back after write |
| Slow first load | Core about 6 MB; definitions downloaded only when needed |
| Browser storage cleared | Backups are also offered as files |

## Decisions needed

1. **CCC bench module:** which BCM or IPC will be available? Phase 5 cannot be accepted without one.
2. **Hosting:** local only, or a private HTTPS site? This decides whether keys and SBLs ship with the page.
