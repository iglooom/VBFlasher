# VBFlasher web app

A static page: no backend, everything runs in the browser. Needs Chrome or Edge and an ELS27/OBDLink (serial) or a
gs_usb adapter.

```sh
python3 web/stage.py --serve      # build web/dist and serve it at http://127.0.0.1:8780/
```

Add `?mock` to the address to try it with simulated modules. `web/node_modules` must hold `pyodide` 314.0.8
(`npm install` in `web/`).

## Hosting

Copy `web/dist` to any HTTPS server (USB and serial access need HTTPS). Put a login in front of it: `py/ecu_db.py`
contains the security keys. `.wasm` must be served as `application/wasm` and `.mjs` as `text/javascript`; nginx gets the
second one wrong by default, and the page then does not start.

VBFs, including the boot loaders, are not in the build. The page asks its own server for `ids/...`, which has to be passed
on to the part-search service. For nginx, with the app at the site root:

```nginx
location ~ ^/ids/((?:file|api/fdrs)/[A-Za-z0-9-]+|fdrs/[A-Za-z0-9._-]+)$ {
    limit_except GET { deny all; }
    resolver 1.1.1.1;
    proxy_ssl_server_name on;
    proxy_set_header Host ids.xtlt.ru;
    proxy_set_header Authorization "";
    proxy_set_header Cookie "";
    proxy_read_timeout 300s;
    proxy_pass https://ids.xtlt.ru/$1;
}
location ~ \.mjs$ { types { text/javascript mjs; } }
```

`stage.py --serve` does the same (`--ids-url` points it elsewhere). A downloaded file is used only if its header names the
requested part, its length and CRCs are right and, for boot loaders this repository has, its SHA-256 matches
`sbl.sha256.json`. Good files stay in the browser cache.

### https://ford.xtlt.ru/vbflasher/

nginx container `webhosting` on `de.gloo.uk`, config `/root/webhosting/nginx/conf.d/ford.xtlt.ru.conf`, login in
`vbflasher.htpasswd` next to it. `ids/` goes straight to the `ids-partsearch` container. To update the app (no reload
needed):

```sh
python3 web/stage.py && rsync -a --delete --chmod=D755,F644 web/dist/ de.gloo.uk:/var/www/ford.xtlt.ru/vbflasher/
```

## Tests

```sh
cd web && python3 stage.py --quiet && node --test test/*.test.mjs
```
