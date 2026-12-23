"""Serve the repo root on localhost (a secure context) for index.html.
Put a PSCM (0x730) application VBF next to this file as app.vbf first."""
import functools, http.server, os
H = http.server.SimpleHTTPRequestHandler
H.extensions_map.update({".mjs": "text/javascript", ".wasm": "application/wasm"})
ROOT = os.path.join(os.path.dirname(os.path.realpath(__file__)), "..", "..")
print("bench test:  http://127.0.0.1:8766/docs/web-poc/live.html   (add ?mock for no hardware)")
print("flash demo:  http://127.0.0.1:8766/docs/web-poc/index.html  then run go({bitrate:500000}) in the console")
http.server.ThreadingHTTPServer(("127.0.0.1", 8766), functools.partial(H, directory=ROOT)).serve_forever()
