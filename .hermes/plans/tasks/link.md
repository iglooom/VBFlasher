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

# Your role: LINK (JavaScript transport, guard, worker host, staging)

Deliver:

1. `web/transport/`: `isotp.mjs`, `gsusb.mjs`, `stn.mjs`, `guard.mjs`, and an `adapter.mjs` with `StnAdapter`, `GsUsbAdapter`, `MockAdapter`
   implementing the contract's Adapter interface. Start from the proven files in `docs/web-poc/`; keep every hardware-proven detail:
   - STN: probe with `AT` then `ATI` (a bare CR repeats the last command), never send STFAC, STCTOR 1000,1000, STCSEGR/STCSEGT 1,
     STCFCPA tx,rx, ATCRA rx, ATAT0, `STPX` with `l:<n>` + `DATA>` + hex + CR for long requests, `t:` max 32767, reads with `r:1`,
     other services keep listening through 0x78 and are stopped with a space after the final reply, `3E 80` with `r:0`.
     HS-CAN = STP33, MS-CAN = STP53. maxRequest 2046 for STN11xx, 4094 for STN21xx/22xx, from the `STI` reply. Plain ELM327: refuse.
     Never touch FTDI CBUS pins. Switching bus or module must work without reopening the port.
   - also send requests that expect a 0x78 on a read service without losing the final answer (the PoC only warned about it).
   - gs_usb: several channels on one USB interface, kernel-identical bit timing (36 MHz, 500k: prop 3, seg1 3, seg2 1, sjw 1, brp 9),
     validate against BT_CONST limits, HS=ch0, MS=ch1, I-CAN=ch2. HS and I-CAN share a controller on the bench adapter (last started wins),
     so start only the channel in use and stop it when switching between those two. Error frames counted; TX echo credits.
     Single-channel adapters: offer only the buses they have (user picks which through busOverride).
   - unplug at any moment: pending calls settle, `onLost` fires once, no unhandled rejections.
2. `web/worker/grants.mjs` + `web/transport/guard.mjs`: exactly the contract's table, enforced per byte. `36` totals bounded by the last `34`.
3. `web/worker/worker.mjs`: module worker. Loads Pyodide from a relative path, mounts the Python files, installs `web_shim`, runs ops through
   `web_api.call` with `runPythonAsync`/JSPI, one at a time; `stop` bypasses the queue and calls `web_api.cancel()`; grants opened and
   closed around each op; error codes mapped; `connect`, `disconnect`, `defs_load` in JS. SBL files are fetched only when a CCC op needs them.
   Batch high-rate events/log lines (at most ~20 posts/s) without losing any. Timers must keep working when the tab is hidden.
   `gui_ops.py`, `web_api.py`, `web_shim.py` come from the CORE worker: until they exist, test with your own small Python stand-in kept
   under web/test/, then re-test against the real ones if they have appeared by the time you finish.
4. `web/stage.py`: Python stdlib only. Assembles `web/dist/` from an explicit allow-list (page, app, worker, transport, the needed .py files,
   sbl/*.vbf|VBF, `defs.sqlite.gz` + its sha256, Pyodide's 4 runtime files), prints sizes, writes `version.json` (git commit + dirty flag + date,
   read-only git). `--serve [--port 8780]` serves only `web/dist` on 127.0.0.1 with correct MIME types and `Cache-Control: no-cache`.
   Must fail loudly if a listed file is missing. Nothing outside the allow-list may be reachable (test path traversal).
   The user will later host `web/dist` on a private HTTPS server, so all URLs must be relative and work in a sub-directory.
5. `web/package.json` (type module, pyodide 314.0.8), `web/.gitignore` (dist, node_modules). For your tests symlink
   `web/node_modules` to `../docs/web-poc/node_modules`.
6. `web/test/ecu.mjs`: frame-level mock ECU (extend the PoC one): several modules on several buses, 10/11/14/19 02/22/27/2E/31/34/35/36/37/3E,
   real key check supplied by the test, 0x78, paced consecutive frames, NRC injection, dropped replies, and a **fake STN chip** behind a fake
   SerialPort that reproduces the chip behaviour above (including bare-CR repeat, `?` for unknown commands and `t:` > 32767, `DATA>` prompt,
   DTR-less open, garbage at wrong baud rates).
   `MockAdapter` in the page uses it with a WACM (0x725), a BCM (0x726, DV6T hardware, 512-byte CCC at 0x8000 that survives writes) and an IPC
   (0x720 on MS-CAN) so the whole UI can be tried without hardware. Use invented serials/VINs.
7. Tests with `node --test web/test/`: guard allow list and a longer deny list per op; STN start-up from dirty states; long send/receive; 0x78 on
   reads and writes; timeouts; keepalive never inside a segmented transfer; module and bus switching; unplug mid-transfer; stop during a
   poll; worker error mapping.

Run Node as `node` (v24). Report: /home/gl/Projects/ford/VBFlasher/.hermes/plans/reports/link.md
