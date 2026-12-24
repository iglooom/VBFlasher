# VBFlasher in the browser: feasibility

December 2026. Proof of concept in [`web-poc/`](web-poc/).

## Verdict

**Feasible, and most of the Python can be reused rather than rewritten.** The existing
`vbflasher.do_flash` ran unmodified in Chrome (Python compiled to WebAssembly, via Pyodide) and
completed a full PSCM flash against an emulated gs_usb adapter and ECU. The written image and the
erase list matched the VBF exactly.

**Real hardware, read-only: works.** The page in Chrome read a bench WACM through an ELS27 over Web Serial.
A 1000-request timing run lost nothing (median 16.0 ms, p99 16.2 ms, max 20.4 ms), including about 10 s with the
tab hidden. gs_usb has not been driven from the browser yet, and nothing has been flashed.

**SBL load and start: works through the ELS27.** The page's code, run in Node on the real adapter, unlocked the
WACM, loaded `NL1T-14G585-AA` into RAM and started it, six times out of six. A gs_usb capture showed all 1968
bytes identical to the file. A deliberately flipped byte was caught by the module's CRC and the SBL was not started.
The same test then passed in Chrome on the real module (2.6 s, 2026-12-23).

**The app is in `web/`** (`python3 web/stage.py --serve`, then http://127.0.0.1:8780/; add `?mock` to try it without
hardware). Its worker, run in Node on the ELS27 and bench WACM on 2026-12-23, read identity, DTCs and DE00-DE04, wrote
`DE01` with read-back and restored it, and cleared the DTCs. Not yet run on real hardware: the CCC path, MS-CAN, gs_usb.

| Backend | Verdict | Use for |
|---|---|---|
| gs_usb via WebUSB | Go, build first | Everything, including flashing |
| OBDLink EX / MX+ (STN chip) via Web Serial | Go, build second | Diagnostics; flashing once bench-proven |
| Generic ELM327 / clones via Web Serial | Limited | Ident, DIDs, DTCs. Block flashing |

"Cross-platform" means Chrome or Edge on Windows and macOS, probably ChromeOS and Android.
It does not include iOS or Safari. On Linux the native tool stays the better choice.

## What was tested

The PoC loads the repo's own `vbf.py`, `vbflasher.py`, `ecu_db.py` and SBLs, and replaces only the
host layer in memory. A JavaScript gs_usb driver and ISO-TP stack talk to a mock WebUSB device; behind
it is an ECU emulator working at CAN-frame level. Test file: `BV6T-14C217-AF`, 467 KiB, 128-byte blocks,
bus paced at 500 kbit/s.

| Test | Result |
|---|---|
| Full flash, Node | Completed, image identical, 24.0 KiB/s |
| Full flash, Chrome 158, inside a Web Worker | Completed, image identical, 20.7 KiB/s |
| Bus pacing off (software ceiling) | 1288 KiB/s, so the browser code is not the bottleneck |
| +1 ms USB latency, 128-byte blocks | 17.3 KiB/s (from 24.0) |
| +1 ms USB latency, 1024-byte blocks | 25.8 KiB/s (from 27.3) |
| `--quiet-bus`, broadcast keepalive | Completed |
| `--recovery` | Completed, but the emulated ECU answered at once; the 12 ms flood was not stressed |
| Silent ECU; ECU dying mid-download | Both abort cleanly with the normal error |
| Integrity check of a 31.9 MiB compressed part | 4.0 s, versus 2.0 s native |
| Definitions database (36 MB SQLite) | Opens and queries |
| Built-in self-test | 138 checks pass, then it stops where it starts a real thread |

Real flashes in `logs/` run at 4 to 25 KiB/s, with 10 to 160 ms per transfer. Added USB latency of 1 to
2 ms per transfer would therefore cost roughly 1 to 20 %, worst on modules with 128-byte blocks.

## Why the port is small

All bus traffic goes through a narrow seam:

| Linux-specific piece | Where | Browser replacement |
|---|---|---|
| ISO-TP socket | `vbf.open_isotp` | JavaScript ISO-TP over WebUSB |
| Raw CAN socket | `vbf._raw_can` | Same driver, raw frames |
| Interface checks in `/sys/class/net` | `vbf.iface_is_up`, `vbflasher.py`, `gui_backend.py` | Adapter/channel picker |
| Threads: keepalive, PBL flood, progress | `vbf.py` | Cooperative tasks |
| y/N prompts | `input()` in `vbflasher.py` | Page dialog |

The blocking Python code can stay blocking because browsers now ship JSPI, which suspends WebAssembly
while it waits for an asynchronous call. ISO-TP must stay in JavaScript so frame timing does not depend on
Python.

The PySide6 GUI (2690 lines) does not carry over. The page needs a new UI, and since a browser cannot
start subprocesses, it calls the command functions directly.

### The lock trap

Pyodide has one OS thread, so `threading.RLock` always looks already owned by the caller and excludes
nobody. With the stock lock, the first keepalive that landed inside a segmented transfer aborted the
flash. This is the same failure as the Errno 70 keepalive race fixed earlier. A lock that tracks
cooperative tasks fixed it: 1079 keepalives held back, none mid-transfer. This needs a permanent
regression test.

## Browser and OS support

| | gs_usb (WebUSB) | OBDLink EX / ELM327 USB (Web Serial) | OBDLink MX+ (Bluetooth serial) |
|---|---|---|---|
| Chrome/Edge, Windows | Yes, if the firmware offers WinUSB descriptors | Yes | Yes |
| Chrome/Edge, macOS | Yes | Yes | Yes |
| Chrome/Edge, Linux | Only after unbinding the kernel driver | Yes | Yes |
| Chrome, Android | Likely, untested | Only on some phones | Yes, with reported regressions |
| Firefox desktop | No | Yes (151+) | No |
| Safari, all iOS browsers | No | No | No |

- **Linux:** the kernel's `gs_usb` driver claims the adapter, and Chrome will not detach it. The
  detach feature is off by default on Linux and its allowlist omits `gs_usb`. A udev rule can unbind it,
  but then `can0`..`can2` disappear for every other tool.
- **Windows:** candleLight firmware gets WinUSB automatically. The bench adapter reports itself as
  `budgetcan gs_usb`; whether its firmware has those descriptors is unchecked.
- **Hosting:** needs HTTPS or localhost. The user picks the adapter in a browser prompt once per site.

## Backends

### gs_usb

Raw CAN frames, so every existing feature maps across: broadcast keepalive, quiet-bus, PBL flood and
several channels on one adapter. The bench adapter exposes one USB interface with three channels, which is
the layout WebUSB needs. The PoC driver handles one channel; multi-channel and error-frame handling remain
to be written.

### OBDLink EX / MX+ (STN)

The chip does ISO-TP itself: `STPX` sends a whole message and `STCSEGT 1` segments it. `STPPMA` can send
the periodic keepalive.

- **MS-CAN needs an EX or MX+.** LX, SX and CX lack it, and five profiles in `ecu_db.py` use MS-CAN.
- **Message size:** 4 KB on EX/MX+, 2 KB on LX/SX. BCM and IPMA declare 3 to 4 KB blocks, so
  `download_blocks` needs a cap set by the adapter.
- **Speed (calculated):** hex text doubles the data. At 2 Mbit/s a 4 KB block adds about 41 ms, some 25 %.
  At 115200 baud the ceiling is about 5 KiB/s.
- **One bus at a time**, and no route to the I-CAN profile (WACM).
- **Unproven:** the 12 ms recovery flood, and long `0x78` waits during erase.

**Measured on an ELS27 v2.0 rev 1.6** (STN1170, firmware 5.10.1, FTDI, 500000 baud, bench WACM at 500 kbit/s):

- 3000 single-frame reads: none lost, median 16.0 ms, p99 17.0 ms.
- 3000 reads segmented in both directions (9-byte request, 105-byte reply): none lost, median 29.8 ms.
- With the default flow-control timeout, 1 of 1500 segmented requests failed with `FC RX TIMEOUT`.
  `STCTOR 1000,1000` is therefore part of the setup, but optional: an ELS27 with STN2120 firmware v4.1.1 answers
  `?`, and the app then keeps the chip's own timeouts.
- Requests up to 2045 bytes were sent as one segmented message (`l:<n>`, `DATA>`, hex, closing CR).
- `STPX` accepts `t:` up to 32767 ms. For replies that may start with `0x78`, omit `r:1` and stop listening
  with a key press after the final reply; that costs about 13 ms per request.
- `STFAC` removes the chip's own flow-control filters and breaks segmentation. Use `ATCRA` instead.
- A bare carriage return repeats the last command, so never use one to probe the adapter.
- The FTDI latency timer is 16 ms on Linux and Web Serial cannot change it. With 128-byte blocks that would
  add up to 16 ms per transfer, more than doubling an 11 ms PSCM cycle. Larger blocks hide it.

**HS/MM-CAN relay on ELS27.** The method depends on the board:

| Board | Relay control |
|---|---|
| v3.0 and later (STN2120) | `STGPC 35:O`, then `STGPOW 35:1` for MM-CAN or `35:0` for HS-CAN |
| rev 2.0 (STN1170, Prolific) | An STN pin, number not published |
| Older FTDI boards, including rev 1.6 | FTDI `CBUS0`, out of reach of Web Serial |

On the bench rev 1.6, taking `CBUS0` as a GPIO (`/dev/gpiochip*`) silenced the serial link until the adapter was
replugged. Wiring the bus to pins 6 and 14 avoids the relay. Sources: ffclub.ru thread 311647, pages
[840](https://ffclub.ru/topic/311647/jump_840/), [1440](https://ffclub.ru/topic/311647/jump_1440/),
[1530](https://ffclub.ru/topic/311647/jump_1530/), [2490](https://ffclub.ru/topic/311647/jump_2490/), and the
[ELS27 manual](https://els27.ru/index.php?route=information/information&information_id=11).

### Generic ELM327

It has no segmented send, so the host must push each 8-byte frame as text and wait for a prompt.
That gives roughly 1 to 3 KiB/s at best (calculated). Clones also truncate long commands. FORScan disables
programming on them by default and no longer recommends any "ELM327". Allow reads; refuse erase and write.

## Risks

| Risk | Mitigation |
|---|---|
| Tab closed or crashed mid-flash | Run in a Worker, warn before unload. Recovery is the existing PBL path |
| Laptop sleeps mid-flash | Screen wake lock; refuse to start without it |
| Chrome throttles or freezes a background tab | 10 s hidden had no effect. Still to test: over 5 minutes hidden, and minimised, before allowing writes |
| Adapter unplugged | Same as today: abort, then recover through the PBL |
| Site publishes keys and SBLs | Self-host privately, or have users supply their own SBLs |
| Browser and CLI behaviour drift | One Python core, same tests for both |

First load is about 6 MB compressed, plus 1 MB of SBLs. The definitions database adds 19 MB and should be
loaded on demand. An installable offline version is possible, which matters in a garage.

## Alternatives

| Option | For | Against |
|---|---|---|
| **Pyodide core + web UI** (recommended) | Reuses the proven flash logic | About 6 MB first load, needs the cooperative lock |
| Rewrite in TypeScript | Smaller, conventional | Re-implements proven write paths; two codebases |
| Local helper + web page | Works with SocketCAN on Linux | Still an install; Chrome prompts for local access |
| Native desktop with a Python gs_usb backend | Keeps the current GUI, no browser limits | Needs an installer per OS |

The desktop option uses the same transport seam, so step 1 below pays off either way.

## Plan

1. **Transport seam.** Add a transport interface to `vbf.py` with SocketCAN as the default, an adapter
   block-size cap and the cooperative lock. CLI behaviour stays the same.
2. **gs_usb on the bench, read-only, then SBL-only, then a stock PSCM reflash.** This is the go/no-go gate.
3. **Web UI:** connect, ident, DTCs, DIDs, flash plan and confirmation, progress, log download.
4. **OBDLink backend**, following the same three bench steps. Generic ELM327 gets read-only access.
5. **Offline install, Android, and the hidden-tab and sleep tests.**

**Stop and choose the desktop option if** step 2 shows lost frames, or a hidden tab stalls a transfer.

## Reproducing

```sh
cd docs/web-poc && npm i
node run.mjs flash '{"file":"/path/BV6T-14C217-AF.vbf"}'
# options: "maxBlock":1026  "usb":1  "bitrate":0  "silent":true  "dieAt":500
#          "safe":false,"args":["--tp-interval","0.02"]   <- shows the lock failure
```

For the bench page with real hardware, start `python3 serve.py` and open `live.html` in Chrome. It reads only:
`guard.mjs` lets services 3E, 22 and 19 through. The SBL test additionally opens unlock, download and start for
the exact blocks of the selected SBL, and reset. Erase and all other addresses stay blocked. Add `?mock` to try it without hardware. gs_usb on Linux
first needs `sudo ./adapter.sh browser`, and `sudo ./adapter.sh kernel` to undo it.

For the emulated flash in the browser, copy the VBF to `app.vbf`, start `python3 serve.py` and open the URL it prints.

## Sources

- Browser support: [WebUSB](https://caniuse.com/webusb),
  [Web Serial](https://caniuse.com/web-serial),
  [Web Serial on Android](https://embeddedera.com/notes/can-a-phone-browser-configure-your-device-over-web-serial),
  [Android Bluetooth regression](https://issues.chromium.org/issues/575560143),
  [JSPI](https://web-platform-dx.github.io/web-features-explorer/features/wasm-jspi)
- Chromium: [driver detach allowlist](https://raw.githubusercontent.com/chromium/chromium/main/services/device/usb/usb_interface_detach_allowlist.cc),
  [feature defaults](https://raw.githubusercontent.com/chromium/chromium/main/services/device/public/cpp/device_features.cc)
- Pyodide: [stack switching](https://blog.pyodide.org/posts/jspi/),
  [thread limits](https://pyodide.org/en/314.0.0/usage/wasm-constraints.html)
- gs_usb: [candleLight firmware](https://github.com/candle-usb/candleLight_fw),
  [webusb-can, an existing browser CAN console](https://github.com/roaldnefs/webusb-can)
- STN / ELM327: [OBDLink programming manual](https://scantool.net/scantool/downloads/678/obdlink_frpm_e.pdf),
  [OBDLink model comparison](https://support.obdlink.com/support/solutions/articles/43000713351-which-obdlink-adapter-is-right-for-me-),
  [FORScan adapter table](https://forum.forscan.org/viewtopic.php?t=26219),
  [FORScan on ELM327 programming](https://forum.forscan.org/viewtopic.php?t=14885)
