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

# Your role: UI (page)

Build tranche A of the page: shell, Modules, DTCs, DIDs, log panel. Configuration and CCC tabs come later in a second tranche by you or another
worker: design the shell so tabs plug in as modules (`web/app/tabs/<name>.js` exporting a small documented interface), and do not show
unfinished tabs.

Study the desktop GUI (`vbflasher_gui.py`: Main toolbar, ModulesTab, DtcTab, DidTab, log dock) for behaviour and wording. This is a working tool
for one expert user next to a car or bench, not a marketing page: dense, calm, fast, readable at arm's length on a laptop, usable with a keyboard.

Requirements:
- `web/index.html` + `web/app.css` + ES modules under `web/app/`. All URLs relative; no inline event handlers; strict CSP in a meta tag that still allows
  the module worker, WebAssembly and same-directory fetches. System font stack. Light and dark via `prefers-color-scheme`. Real contrast in both.
- `web/app/rpc.js`: promise-based client for the contract's messages (events, results, errors, stop, adapter-lost, worker crash). Pages load with
  `?mock` using adapter "mock" so everything works without hardware.
- Top bar: adapter type (ELS27/OBDLink serial, gs_usb), Connect/Disconnect (pickers must run in the click handler; when exactly one permitted serial
  port exists, use it without the picker), bus wiring override (Automatic / HS-CAN pins 6-14 / MS-CAN pins 3-11 / I-CAN),
  module picker with search (name, short name, CAN id) and its bus, plus a custom CAN id; Stop; current job and result.
  Modules on a bus the adapter cannot reach stay selectable but say why they cannot be used.
  Remember settings (adapter, override, module, tab, options) in localStorage.
- Modules tab: scan reachable modules with live rows; present/silent, F111, F188, F110, F113, F124, VIN, best definition; "Use this module" by
  double-click, Enter or button; copy cell/row.
- DTCs tab: read, scan all, status mask, show not-completed, code/raw/status/description, sort, filter, export CSV; clear one (then re-read) and clear ALL
  with its stronger, separate confirmation (it is a broadcast and unconfirmed).
- DIDs tab: list of DIDs or ranges with validation (same syntax as the desktop: check `_dids`/`_norm_did`), session and unlock selectors, read, poll
  (interval, changes only, stop on value), results table with time, DID, name, length, hex, decoded; write one DID: always read first, confirm
  dialog with old -> new bytes and length change warning, then show read-back match or mismatch; Reset module button with confirmation.
- One generic confirm dialog (`<dialog>`), default focus Cancel, Escape cancels, returns focus.
- Log panel: human log and request/reply trace, autoscroll that pauses when the user scrolls up, copy, download as .log, clear, resizable or
  collapsible. Must stay smooth at 50 000 trace lines (cap or virtualise, and keep the full text for download).
- Definitions: DTC descriptions and DID names need `defs_load`. Offer it with its size and show progress; everything must work without it.
- States to design properly: not connected, unsupported browser (no WebUSB/Web Serial/JSPI), adapter busy or lost, module silent, module refuses
  (NRC text), operation stopped, empty results. Messages say what happened and what to do.
- During writes: wake lock, beforeunload, refuse if `document.hidden`.

Testing: `web/test/fake-worker.mjs` implements the contract with realistic canned data and delays (use invented VINs/serials) so you do not depend on the
other workers. Write `web/test/ui.test.mjs` for `node --test` that drives real headless Chrome (`/usr/sbin/google-chrome-stable --headless=new
--remote-debugging-port=0 --user-data-dir=<temp>`) over CDP with Node's built-in WebSocket and a tiny static server from Node's stdlib on a random
port. Cover each flow, error states, keyboard use, dialogs, settings persistence and the 50 000-line log. Fail on any console error or unhandled rejection.
Take screenshots (1280x800 and 390x844, light and dark) into ~/.hermes/cache/scratch/web-ui-shots/, LOOK at each one with your vision tool, and fix what looks
wrong: overlaps, clipping, misalignment, wasted space, unreadable contrast, layout shift when results arrive.
If `web/worker/worker.mjs` exists when you finish, also try the page with it and `?mock`, and report what happened.

Report: /home/gl/Projects/ford/VBFlasher/.hermes/plans/reports/ui.md (include the screenshot paths)
