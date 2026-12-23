You were stopped by an API usage limit. It has reset. Continue your role from where you were; your earlier rules still bind
(no hardware, no git writes, own files only, the five user-edited files stay untouched, no new dependencies, no skill or memory edits).
Read /home/gl/Projects/ford/VBFlasher/.hermes/plans/web-contract-addendum.md first. Be economical: do not re-read files you already know, no broad exploration.
Save progress as you go: update your report file after each finished item, so another interruption loses nothing.

# Remaining for LINK (state measured by the parent just now)

- guard.test.mjs 14/14 and transport.test.mjs 22/22 pass.
- worker.test.mjs: 3 pass, 9 fail. First cause: ENOENT for /home/gl/Projects/ford/VBFlasher/web/vbf.py, so `web_shim`/`web_api` never import. Fix the file mapping,
  then test against the REAL CORE files (gui_ops.py, web/worker/web_api.py, web/worker/web_shim.py exist and are complete; do not edit them).
- web/stage.py does not exist. Write it as specified in your original task, including the tests for path traversal and missing files.
  Then prove the staged build: serve web/dist on a random port, load it in headless Chrome with `?mock`, and through the page's own worker run
  connect, scan, dtc_read, dtc_clear, did_write, defs_load, ccc_locate, ccc_read, ccc_plan, ccc_write (one changed byte), ccc_read again.
  If the page UI is still changing, drive worker.mjs directly from a tiny test page served by the test, not from the UI.
- Verify in that run that the guard is closed after success, error and stop, and that a request outside the grant is refused.
- SBL file names in the CCC path must be fetched before Python opens them; check with ccc_locate, which already reads the SBL file.
- Remove empty web/test/py if unused. Ignore `__pycache__` in web/.gitignore.

Finish with /home/gl/Projects/ford/VBFlasher/.hermes/plans/reports/link.md.
