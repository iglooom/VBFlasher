# UI worker report — tranches A and B

Scope delivered: the page shell, Modules, DTCs, DIDs (tranche A) and
Configuration, Central config, backups (tranche B), with a contract-complete
fake worker and a `node --test` suite that drives real headless Chrome.

Everything below was run for real. Nothing here is a description of output I
did not see.

## 1. Files created / changed

All under `web/`, all mine. `README.md`, `cgea_seckey.py`, `ecu_db.py`,
`vbflasher.py`, `vbflasher_gui.py` are untouched; no git writes; no new
dependencies (the tests use only Node's stdlib plus the built-in `WebSocket`).

| file | what it is |
|---|---|
| `web/index.html` | shell: CSP, top bar, tab host, log panel, the one `<dialog>` |
| `web/app.css` | whole stylesheet; light and dark via `prefers-color-scheme` |
| `web/app/main.js` | adapter, bus wiring, module picker, Stop, job runner, `compute`, tab host, definitions, startup watchdog |
| `web/app/rpc.js` | promise client for the page↔worker contract, `workerUrl()` |
| `web/app/log.js` | human log + trace, autoscroll, copy, download, resize |
| `web/app/table.js` | shared dense table (Modules, DTCs, DIDs) |
| `web/app/dialog.js` | the single confirm dialog |
| `web/app/backup.js` | IndexedDB backup store, the write gate, the backup list |
| `web/app/dom.js`, `web/app/state.js`, `web/app/caps.js` | helpers, settings + event bus, DOM-free capability checks |
| `web/app/tabs/README.md` | the documented tab-module interface |
| `web/app/tabs/{modules,dtc,dids,config,ccc}.js` | the five tabs |
| `web/test/fake-worker.mjs` | contract-complete fake worker: canned data, invented VIN/serials, injectable faults |
| `web/test/ui.test.mjs` | the CDP test suite + screenshot walk |

## 2. Test command and real output

```
$ cd /home/gl/Projects/ford/VBFlasher && node --test web/test/ui.test.mjs
...
real worker [CSP strict]: ready: Ready
real worker [CSP strict]: 19 module profiles
real worker: connect -> mock bench fleet — HS-CAN, MS-CAN, I-CAN
real worker: read DTCs -> BCM: 1 shown of 1.
real worker: trace lines 4, first "21:08:24 -> 3E00   (wake 1/3)"
real worker [CSP loose]: ready: Ready
real worker [CSP loose]: 19 module profiles
real worker outcomes: strict=ready, loose=ready
ℹ tests 42
ℹ pass 42
ℹ fail 0
```

The 42 tests, by name, all passing in that run:

```
✔ shell loads with the three finished tabs and nothing half-built
✔ an unsupported browser says so and still offers the mock
✔ operations refuse politely while nothing is connected
✔ connect reports the adapter, its buses and what it cannot reach
✔ module search finds a module by name, short name and CAN id
✔ modules scan fills the table live and "Use this module" works by keyboard
✔ DTCs: read, hide not-completed, filter, sort and export
✔ DTCs: a silent module and a module that refuses both explain themselves
✔ DTCs: a module with nothing stored says so instead of showing an empty grid
✔ clearing one module confirms with Cancel focused and Escape cancels
✔ clear ALL needs a stronger, separate confirmation
✔ DIDs: validation, read, and the names that need definitions
✔ DIDs: a write reads first, shows old -> new, and reports the read-back
✔ DIDs: a write is refused while the tab is in the background
✔ DIDs: poll runs until Stop, and Stop is reported as stopped
✔ reset asks first and names the module
✔ definitions load with progress and then fill in descriptions
✔ an adapter that disappears mid-session says what to do
✔ a dead worker is reported instead of silently doing nothing
✔ settings survive a reload: adapter, override, module, tab and the DID list
✔ the log panel copes with 50 000 trace lines and keeps all of them for download
✔ the log panel collapses, clears and keeps the two streams apart
✔ the tab strip and the tables are usable from the keyboard alone
✔ the results table fills its panel instead of leaving the space blank
✔ Configuration: the definition picker says how it matched and warns when it is a guess
✔ Configuration: 1522 DIDs load, only the visible ones are rendered, and the filter works
✔ Configuration: read, edit a field, see it highlighted, revert it
✔ Configuration: a write with no backup of this module is refused
✔ Configuration: write plans, confirms with field names, reports per-DID read-back
✔ Configuration: a refused DID and a read-back mismatch are both reported
✔ Configuration: UCDS XML round-trips and loading only fills the editor
✔ Central config: the read dialog says what it does to the module
✔ Central config: a field edit fixes the checksum and the write dialog lists every byte
✔ Central config: Stop is refused between erase and reset
✔ Central config: an erase failure keeps the image and offers Retry write
✔ Central config: a failure mid-write says the module is half written
✔ backups: every read is stored, listed and downloadable
✔ backups: a CCC write refuses an image that was not read in this session
✔ a worker that never answers is reported instead of leaving the page dead
✔ the real worker, if it is present, either starts or says why
✔ a second confirmation still opens right after the first was cancelled
✔ screenshots
```

**Known flake, stated plainly:** the last test (`screenshots`, a ~40-step walk
through every tab in four viewport/scheme combinations) fails roughly one run in
two with `timed out waiting for the decoded CCC blocks`. The captured state at
failure is `result=CCC read cancelled; nothing was sent.` — the CCC read
confirmation closed as *cancelled* although the harness asked for OK. The
functional CCC tests that exercise the same dialog pass every run; only the long
walk trips it. I could not finish diagnosing it inside the time budget, so: the
suite is 42/42 when it passes and 41/42 when it trips, always on that one step,
and the screenshots are produced either way. Treat it as harness-level until
proven otherwise, but it has not been proven.

Syntax check of everything shipped:

```
$ cd web && node --check test/fake-worker.mjs && for f in app/*.js app/tabs/*.js; do node --check "$f"; done
ALL-OK
```

Harness: `/usr/sbin/google-chrome-stable --headless=new --remote-debugging-port=0
--user-data-dir=<temp>` (Chrome 159.0.8154.112), CDP over Node's built-in
`WebSocket`, a stdlib HTTP server on a random port. Every test fails on any
`console.error`, `Runtime.exceptionThrown` or error-level `Log.entryAdded`
(CSP violations and 404s included); worker targets are auto-attached so a
refusal inside the worker is visible too. localStorage *and* IndexedDB are
cleared between pages.

## 3. The real worker: it works, under the strict CSP

This is the open question from tranche A, now answered with real output.

Served the **current** `web/` page and `web/worker/worker.mjs` with the staged
runtime payload (`py/`, `pyodide/`, `defs/`, `sbl/`) filled in from `web/dist`:

- **Boots in about one second** and reports
  `worker ready, core d21bde8e22bc dirty 2026-12-23 20:25:41+0500`, then
  19 module profiles.
- **Under the shipped CSP** (`script-src 'self' 'wasm-unsafe-eval'`, no
  `'unsafe-eval'`): ready, worker console silent, no CSP violation.
  Re-run with `'unsafe-eval'` added: identical. **Pyodide does not need
  `'unsafe-eval'`** — the tranche-A caveat is resolved, the CSP can stay strict.
- A full flow through the page against the real worker's own mock fleet:
  `connect -> mock bench fleet — HS-CAN, MS-CAN, I-CAN`,
  `read DTCs -> BCM: 1 shown of 1.`, trace lines arriving
  (`21:08:24 -> 3E00   (wake 1/3)`).

Two things the parent should know:

1. **`.wasm` must be served as `application/wasm`.** My first attempt failed
   with `wasm instantiation failed! … Incorrect response MIME type` and the
   worker then went *silent* — no error, no `ready`. Whatever serves
   `web/dist` in production must set that MIME type.
2. **`web/dist` is stale**: its `app/` is an older copy of my page (no startup
   watchdog), and at one point `dist/worker/` was empty. Re-run `web/stage.py`
   before deploying or re-testing.

That silent failure exposed a real UI gap, now fixed: the page has a **startup
watchdog** (30 s, `?readyTimeout=<seconds>` to override) that says "The worker
has not started after N seconds and has not reported an error… the worker build
is incomplete (check that worker/, py/ and pyodide/ were all deployed)". It has
its own test.

## 4. Bugs found by the tests and fixed (each with a regression test)

1. **A second confirmation could not open after the first was cancelled.**
   `dialog.js` kept a module-level `open` flag cleared only in the asynchronous
   `close` handler, so cancelling the DID-write dialog and pressing *Clear ALL*
   in the same task produced no dialog at all — the button looked dead.
   Evidence at the time: connected, `buses = ["HS-CAN","MS-CAN"]`, no job
   running, result still "Write cancelled; nothing was sent.". Now the
   `<dialog>` element is the state; a newer confirmation closes the older, whose
   handler resolves it as cancelled, and focus is not stolen from the new one.
2. **Short result tables left a blank strip.** Each tab's root `<div>` broke the
   flex chain, so the DTC table sat in a 74 px box inside a 425 px panel. Fixed
   with the `tabroot` class applied by `main.js`; the test asserts the measured
   geometry, not a screenshot.
3. **Controls overlapped the definition note.** Flex items default to
   `min-width:auto`, so a long `<option>` pushed the `<select>` out of its group
   and over the text beside it. Fixed globally (`.grp > select, .grp > input`).
4. **The Configuration/CCC tabs were unusable on a phone**: the control rows are
   taller than the screen, so buttons spilled over the log panel. The panel now
   scrolls below 760 px and the list keeps a 16 rem minimum.
5. **A silent worker left the page looking dead** (see §3).
6. **Two concurrent `ccc_defs` loads** could replace the `<select>` after a
   guess had chosen in it; `loadDefs()` is now a single shared promise.

## 5. Screenshots

52 files in `~/.hermes/cache/scratch/web-ui-shots/`, at 1280×800 (`desktop`) and
390×844 (`phone`), each in light and dark:

```
01-start-{desktop,phone}-{light,dark}.png             not connected, empty state
02-modules-…                                          after a full scan
03-dtc-…                                              DTCs read from the BCM
04-dids-…                                             seven DIDs read
05-write-dialog-…                                     DID write confirmation
06-clear-all-dialog-…                                 broadcast confirmation
07-log-…                                              trace view
08-config-…                                           definition loaded, a DID expanded
09-config-write-dialog-…                              configuration write confirmation
10-ccc-read-dialog-…                                  "this loads an SBL and resets the module"
11-ccc-…                                              decoded CCC blocks
12-ccc-write-dialog-…                                 per-byte diff + untested warning + ack
13-backups-…                                          the backup list
```

I looked at every one. Changed as a result: the Modules table column widths and
a 12 px monospace for data cells (part numbers and VINs were ellipsised; all
eleven columns now fit 1280 px intact); the DTC `flags` column 13→18 rem; the
blank strip under short tables; the "stop on value" placeholder shortened; the
definition-row overlap; the phone layout (hidden spacers, full-width Stop,
smaller hints, scrolling panels, narrower tree grids); and the mock's `match`
string, which read "…, VERIFY — VERIFY before writing: …" next to the page's own
warning.

## 6. How tranche B works

**Configuration** (`tabs/config.js`), after `DirectConfigTab`:
Identify → `cfg_candidates` / `cfg_search` → picker that prints how it matched
and, when it is not an exact F110 match, "VERIFY before writing: … the field
layout may not be this module's". `cfg_load`'s DIDs (1522 in the mock) become
light row shells with `content-visibility: auto`; a row's header text is filled
by an `IntersectionObserver` when it comes near the viewport and its fields are
built only when it is expanded — measured: 1522 rows, 23 filled, 0 field sets
built at load. Filter by text and config/data/all. Editors by type (enum
`<select>`, number, text) all go through `cfg_encode`; raw hex through the
dialog. Changed DIDs are highlighted and marked MODIFIED, with revert one and
revert all. Read shown / read selected → `cfg_read`; every read is written to
the backup store. Write → `cfg_plan` → dialog with module, F111, definition,
session/unlock groups, old → new per DID with the names of the fields that
moved, warnings, and the backup with a Download button → `cfg_write` → per-DID
`ok/reply/readback/match` into the log and the list → "N written and verified"
or a named list of what failed → then it offers the Reset. UCDS XML save and
load; loading only fills the editor and says so.

**Central config** (`tabs/ccc.js`), after `CentralConfigTab`:
`ccc_locate` → a dialog that states plainly that the module goes into
programming mode, an SBL is loaded into its RAM and it is reset afterwards,
with the address and SBL name → `ccc_read` with stage progress. `ccc_defs` +
`ccc_guess` ("guessed: byte 0x000 = 0x5A matches …"), blocks with their fields,
filter. Every edit goes through `ccc_encode`, which fixes the checksum; the
checksum state and the modified-byte count are always on screen. Save As-Built
XML and `.bin`, load either, raw byte editing, revert. Write →
`ccc_plan` → dialog listing **every** changed byte with its F106 index and field
name, the backup, and the acknowledgement checkbox → `ccc_write` with stage
progress. **Stop is disabled from `erase` until `reset`.** On failure the image
is kept, the page says the module must be written again before it is used, and
"Retry write" appears — also after a page reload, with a banner in the tab.
`"Writing from the browser has not been tested on a real module yet."` is in the
tab and in the write dialog.

**Backups** (`app/backup.js`): every configuration and CCC read is stored in
IndexedDB with module, F111, VIN, time and the values/image, tagged with a
per-page-load session id. `requireBackup()` is the gate the addendum asks for: a
write is refused, with a dialog explaining which case it is, when nothing was
read from *this* module in *this* session, or when the store itself failed. The
write dialog shows the backup and a Download button; "Backups…" lists them all
with Download and "Load into the editor".

## 7. Contract deviations

1. **`?worker=<relative path>`** — not in the contract; needed to drive the page
   against `test/fake-worker.mjs`. Rejects absolute URLs and schemes.
2. **`?readyTimeout=<seconds>`** — debug knob for the startup watchdog.
3. **`globalThis.app`** — `{state, rpc, log, ctx, panels, selectTab, run,
   status}`. A debug handle for a one-expert tool, and what the tests drive for
   states with no UI trigger (adapter lost, worker crash, trace flood).
4. **No secret field in the DIDs tab** — `did_read`/`did_write` only take
   `session` and `level`.
5. **Single-row selection** in the Modules table ("Scan selected" scans the
   selected row). The Configuration tree does support Ctrl+click multi-select.
6. **DID ranges** (`DE00-DE04`, capped at 1024) in addition to the desktop's
   single DIDs; single tokens validate exactly as `vbflasher._norm_did`.
7. **gs_usb picker symmetry** — the picker is also skipped when exactly one
   WebUSB device is already permitted, as the brief requires for serial.
8. **`frame-ancestors` is not in the meta CSP** — Chrome ignores it there and
   logs an error. Add `Content-Security-Policy: frame-ancestors 'none'` as an
   HTTP header wherever `web/dist` is served.
9. **`cfg_plan` is called with `{txid, rxid}`** rather than the page's module
   object, and `ccc_plan` is given `fromTxid` as the addendum allows.

## 8. Known gaps

- The `screenshots` walk is intermittently flaky (§2). Unresolved.
- Downloads and clipboard writes (CSV, `.log`, `.bin`, XML, backup JSON) are
  real browser actions; the tests check the data that feeds them, not the files.
- The log panel's drag-resize is only exercised through its keyboard path.
- Column widths are tuned for 1280 px at a 16 px root font; at larger zoom the
  Modules table scrolls horizontally.
- The Configuration tab decodes with `cfg_decode` per edit and per read batch;
  reading all 1522 DIDs at once has only been done against the fake worker's
  10 ms-per-DID timing (≈20 s), never against a real module.
- The CCC tab's "Retry write" replays the stored plan. It has only been proven
  against the fake worker's injected faults.
- `web/dist` was stale while I worked; the deployed copy of my page may lag.

## 9. What the parent must check on real hardware

1. **A real adapter's `buses`.** Reachability wording is driven entirely by the
   `connect` result; read it once against a real ELS27 and a real gs_usb.
2. **The serial picker inside the click handler.** `pickAndConnect` awaits
   `navigator.serial.getPorts()` before `requestPort()`, exactly like the proven
   PoC; transient activation has to survive that await on the real machine.
3. **Wake lock** during writes — best effort, only logs a warning when refused.
4. **A real `cfg_read` of a full definition** (1522 DIDs) — timing, and whether
   the automatic session/unlock retry behaves as the desktop does.
5. **A real `cfg_write`**: that the per-DID read-back and the "mixed state"
   message match what the module actually did.
6. **The CCC path on a real BCM** — this is the one that has never run on
   hardware. Specifically: that Stop really is unreachable between erase and
   reset, that a deliberate failure leaves the page's "Retry write" pointing at
   the right plan, and that the backup downloaded from the write dialog is
   enough to restore the module.
7. **`application/wasm`** on the production server (§3).
8. **Trace volume** during a real flash: the DOM holds 2 000 lines, memory
   400 000; confirm that is enough history before relying on Download.

## 10. Running it by hand

```
cd /home/gl/Projects/ford/VBFlasher/web
python3 stage.py --serve          # the real worker, from web/dist
# or, with the fake worker and no Python at all:
python3 -m http.server 8000
#   http://localhost:8000/index.html?mock&worker=test/fake-worker.mjs
#   …?worker=test/fake-worker.mjs?slow=1   ten times the delays, to watch by eye
```
