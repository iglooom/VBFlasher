You were stopped by an API usage limit. It has reset. Continue your role from where you were; your earlier rules still bind
(no hardware, no git writes, own files only, the five user-edited files stay untouched, no new dependencies, no skill or memory edits).
Read /home/gl/Projects/ford/VBFlasher/.hermes/plans/web-contract-addendum.md first. Be economical: do not re-read files you already know, no broad exploration.
Save progress as you go: update your report file after each finished item, so another interruption loses nothing.

# Remaining for UI

1. ui.test.mjs: 23 of 24 pass. The `screenshots` test times out waiting for the "Clear ALL" dialog; `#result` says "Write cancelled; nothing was
   sent." and the page is connected. Decide by evidence whether this is a product bug (a dialog that cannot open after another was
   cancelled, or a job still considered running) or a test race. Fix the cause, and add a regression test if it is a product bug.
   Then look at every screenshot and fix what is visually wrong. Write /home/gl/Projects/ford/VBFlasher/.hermes/plans/reports/ui.md for tranche A now, before starting step 2.

2. Tranche B, tab "Configuration" (`web/app/tabs/config.js`), after the desktop `DirectConfigTab`:
   definition picker (cfg_candidates from the live F110, how it matched, search, "verify" warning when it is not an exact match); rows of DIDs that expand
   to fields; filter by text and config/data/all; rendered as rows scroll into view (up to 1522 DIDs); editors by type (list, number, text, raw hex) using
   cfg_encode/cfg_decode; changed values highlighted, revert one/all; read shown or selected; write changed: cfg_plan -> dialog listing old -> new per DID
   with field names -> cfg_write -> per-DID read-back result -> offer Reset. Load/save UCDS XML; loading only fills the editor, never writes.

3. Tranche B, tab "Central config" (`web/app/tabs/ccc.js`), after `CentralConfigTab`: ccc_locate + ccc_read behind a dialog that says the module is put into
   programming mode, an SBL is loaded into RAM and it is reset afterwards; definition guess and picker; fields grouped by block with filter; list and raw byte
   editing via ccc_encode; checksum state always visible; Load/Save As-Built XML and .bin; ccc_plan -> dialog with every changed byte and field name -> ccc_write
   with stage progress. Until the real BCM test is done show, in the tab and the write dialog: "Writing from the browser has not been tested on a real module yet."
   Stop is disabled from erase to reset. On failure keep the image, say the module must be written again before use, and offer "Retry write" also after a page reload.

4. Backups: store what was read (module, F111, VIN if known, time, values/image) in IndexedDB before a write is possible, offer the file, and give a small
   list to reload or download them. A write is refused with a clear reason when no backup from this module exists or storage fails.

5. Extend fake-worker.mjs with these ops and faults (refused DID, read-back mismatch, erase failure, failure mid-write), extend ui.test.mjs to cover each
   flow and fault, add screenshots of both tabs and their dialogs, look at them and fix problems.

Finish with the complete /home/gl/Projects/ford/VBFlasher/.hermes/plans/reports/ui.md.
