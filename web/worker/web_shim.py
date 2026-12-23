"""Browser host layer: patches the unmodified repo modules in memory.

Adapted from docs/web-poc/web_shim.py to the web-app contract:
  * `iface` strings are BUS NAMES ("HS-CAN", "MS-CAN", "I-CAN"), so every call
    carries the bus down to `host.isotp(bus, tx, rx)` / `host.broadcast(...)`;
  * `Ecu.max_request` is set from the adapter, which caps `36` requests;
  * `gui_backend`'s two host hooks are replaced, so `Link` works without
    /sys/class/net and writes its trace to the page instead of logs/.

Nothing is written to disk and no repo file is modified: `install()` only
rebinds module attributes for this worker's lifetime.
"""
import asyncio
import contextvars
import errno
import socket
import types

try:                                    # real worker
    from pyodide.ffi import JsException, run_sync, to_js
except ImportError:                     # CPython tests of the pure-Python parts
    JsException = RuntimeError

    def run_sync(x):
        """CPython stand-in: the tests drive already-resolved values, and in
        the worker the real JSPI version takes over."""
        return x

    def to_js(x):                       # pragma: no cover
        return x


_vt = contextvars.ContextVar("vt", default="main")      # current virtual thread


class Event:
    """threading.Event on the single cooperative task loop."""

    def __init__(self):
        self._f = False
        self._w = []

    def is_set(self):
        return self._f

    def clear(self):
        self._f = False

    def set(self):
        self._f = True
        for w in self._w:
            if not w.done():
                w.set_result(True)
        self._w = []

    def wait(self, timeout=None):
        if self._f:
            return True
        fut = asyncio.get_event_loop().create_future()
        self._w.append(fut)

        async def go():
            try:
                await asyncio.wait_for(fut, timeout)
            except asyncio.TimeoutError:
                pass
        run_sync(go())
        return self._f


class Thread:
    n = 0

    def __init__(self, target=None, daemon=None, args=(), **k):
        self.t, self.a, self.task = target, args, None

    def start(self):
        Thread.n += 1
        name = f"t{Thread.n}"

        async def go():
            _vt.set(name)
            self.t(*self.a)
        self.task = asyncio.ensure_future(go())

    def is_alive(self):
        return self.task is not None and not self.task.done()

    def join(self, timeout=None):
        async def go():
            await asyncio.wait([self.task], timeout=timeout)
        if self.is_alive():
            run_sync(go())


class RLock:
    """Re-entrant per VIRTUAL thread. threading.RLock keys on the OS thread, of
    which Pyodide has exactly one, so it would never exclude anybody and the
    first keepalive landing inside a segmented transfer would kill the flash."""

    def __init__(self):
        self.o, self.n, self.w = None, 0, []

    def acquire(self, blocking=True, timeout=-1):
        me = _vt.get()
        while self.n and self.o != me:
            if not blocking:
                return False
            f = asyncio.get_event_loop().create_future()
            self.w.append(f)

            async def go():
                await f
            run_sync(go())
        self.o = me
        self.n += 1
        return True

    def release(self):
        self.n -= 1
        if not self.n:
            self.o = None
            if self.w:
                f = self.w.pop(0)
                if not f.done():
                    f.set_result(None)

    __enter__ = acquire

    def __exit__(self, *a):
        self.release()


class Lock(RLock):
    """Non-reentrant is not needed here; the cooperative RLock is a superset."""


class IsoTpSock:
    """The subset of a SocketCAN ISO-TP socket that vbf.Ecu uses."""

    def __init__(self, js):
        self.js, self.to = js, None

    def settimeout(self, t):
        self.to = t

    def send(self, b):
        try:
            run_sync(self.js.send(to_js(bytes(b))))
        except JsException as e:
            raise OSError(errno.ECOMM, str(e))

    def recv(self, n):
        try:
            r = run_sync(self.js.recv(1e9 if self.to is None else self.to * 1000))
        except JsException as e:
            raise OSError(errno.ECOMM, str(e))
        if r is None:                   # `undefined`: the transport timed out
            raise socket.timeout()
        py = r.to_py()
        return py.tobytes() if hasattr(py, "tobytes") else bytes(py)

    def close(self):
        self.js.close()


class RawSock:
    """vbf._raw_can's send/close, mapped onto one functional frame per send."""

    def __init__(self, host, bus):
        self.host, self.bus = host, bus

    def send(self, frame):
        # The host takes the bare UDS payload: the guard compares it with what the
        # user confirmed, and an STN chip adds the ISO-TP length byte itself.
        can_id = int.from_bytes(frame[:4], "little") & 0x1FFFFFFF
        n = frame[8]
        if not 1 <= n <= 7:
            raise ValueError(f"not an ISO-TP single frame: {bytes(frame[8:16]).hex()}")
        run_sync(self.host.broadcast(self.bus, can_id, to_js(bytes(frame[9:9 + n]))))

    def close(self):
        pass


class _LogSink:
    """Trace sink for gui_backend.Link: one line per request/reply, to the page.
    `emit` may be None, which makes it a sink that drops everything (Link always
    writes to whatever open_log returned, so it must never be None)."""

    def __init__(self, emit=None):
        self.emit = emit

    def write(self, s):
        if self.emit is None:
            return
        for line in s.splitlines():
            if line:
                self.emit(line)

    def flush(self):
        pass

    def close(self):
        pass


def _open_isotp(host, bus, tx, rx):
    """The worker's host_isotp is async (the STN reconfigures the chip), so the
    promise is resolved here rather than inside every send."""
    r = host.isotp(bus, tx, rx)
    if hasattr(r, "then"):
        r = run_sync(r)
    return IsoTpSock(r)


def _no_download(name):
    """The worker fetches SBLs before Python runs, so a missing one has failed."""
    raise SystemExit(f"the boot loader {name} could not be downloaded; the reason is in the log")


def install(vbf, vf, B, host, safe_lock=True, trace=None):
    """Rebind every host-facing hook. `host` provides isotp/broadcast/
    max_request; `trace` (optional) receives one line per request and reply."""
    import threading
    vbf.threading = types.SimpleNamespace(
        Event=Event, Thread=Thread, Lock=Lock,
        RLock=RLock if safe_lock else threading.RLock)
    vbf.open_isotp = lambda iface, tx, rx: _open_isotp(host, iface, tx, rx)
    vbf._raw_can = lambda iface: RawSock(host, iface)
    vbf.iface_is_up = vf.iface_is_up = lambda i: True
    vf._check_iface = lambda i: None
    vf.download_sbl = _no_download
    vbf.Ecu.max_request = host.max_request()

    # gui_backend.Link: no /sys/class/net, and the trace goes to the page.
    B.check_iface = lambda i: None
    B.open_log = lambda tag, name: _LogSink(trace)

    # The SBL preamble opens its own run log through vbflasher; send those
    # lines to the same sink so a CCC read/write is traced like everything else.
    vf.open_run_log = lambda args, name, op, header="": _LogSink(trace)
    return vbf.Ecu.max_request
