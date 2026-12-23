# Contract addendum (2026-12-23, after the CORE worker finished)

CORE is complete: read `reports/core.md`. All its deviations are accepted and now part of the contract:

- `ccc_locate` / `ccc_plan` also return `sbl.path`; pass the objects back unchanged to `ccc_read`, `ccc_plan`, `ccc_write`.
- `set_host(emit, open_log, cancel=None)`: the worker hands in the cooperative Event.
- Every result also carries `ms`. `cfg_read` adds `values` and `stopped`; `xml_asbuilt_load` adds `indir`.
- `ccc_plan` takes optional `fromTxid` (the module the image was read from) and refuses another module's image.
- Python does not check that a backup exists. **The page must**: no config or CCC write unless the values/image read from
  that module in this session are stored in IndexedDB and offered as a download.
- Files are deployed flat: the Python sources and `web_api.py`, `web_shim.py` go to `/app` in the Pyodide file system.
  In `web/dist` the Python files live in `py/`, SBLs in `sbl/`, Pyodide in `pyodide/`, the database in `defs/`.
