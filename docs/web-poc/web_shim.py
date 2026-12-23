"""Browser host layer: patches the unmodified vbf/vbflasher modules in memory."""
import asyncio, contextvars, errno, socket, types
from pyodide.ffi import run_sync, to_js, JsException

_vt = contextvars.ContextVar("vt", default="main")      # current virtual thread


class Event:
    def __init__(self): self._f = False; self._w = []
    def is_set(self): return self._f
    def clear(self): self._f = False
    def set(self):
        self._f = True
        for w in self._w:
            if not w.done(): w.set_result(True)
        self._w = []
    def wait(self, timeout=None):
        if self._f: return True
        fut = asyncio.get_event_loop().create_future(); self._w.append(fut)
        async def go():
            try: await asyncio.wait_for(fut, timeout)
            except asyncio.TimeoutError: pass
        run_sync(go())
        return self._f


class Thread:
    n = 0
    def __init__(self, target=None, daemon=None, args=(), **k): self.t, self.a, self.task = target, args, None
    def start(self):
        Thread.n += 1; name = f"t{Thread.n}"
        async def go(): _vt.set(name); self.t(*self.a)
        self.task = asyncio.ensure_future(go())
    def is_alive(self): return self.task is not None and not self.task.done()
    def join(self, timeout=None):
        async def go(): await asyncio.wait([self.task], timeout=timeout)
        if self.is_alive(): run_sync(go())


class RLock:
    """Re-entrant per VIRTUAL thread. threading.RLock keys on the OS thread,
    of which Pyodide has exactly one, so it would never exclude anybody."""
    def __init__(self): self.o, self.n, self.w = None, 0, []
    def acquire(self, blocking=True, timeout=-1):
        me = _vt.get()
        while self.n and self.o != me:
            if not blocking: return False
            f = asyncio.get_event_loop().create_future(); self.w.append(f)
            async def go(): await f
            run_sync(go())
        self.o = me; self.n += 1
        return True
    def release(self):
        self.n -= 1
        if not self.n and self.w:
            f = self.w.pop(0)
            if not f.done(): f.set_result(None)
    __enter__ = acquire
    def __exit__(self, *a): self.release()


class IsoTpSock:
    def __init__(self, js): self.js, self.to = js, None
    def settimeout(self, t): self.to = t
    def send(self, b):
        try: run_sync(self.js.send(to_js(bytes(b))))
        except JsException as e: raise OSError(errno.ECOMM, str(e))
    def recv(self, n):
        try: r = run_sync(self.js.recv(1e9 if self.to is None else self.to * 1000))
        except JsException as e: raise OSError(errno.ECOMM, str(e))
        if r is None: raise socket.timeout()
        return r.to_py().tobytes() if hasattr(r.to_py(), "tobytes") else bytes(r.to_py())
    def close(self): self.js.close()


class RawSock:
    def __init__(self, can): self.can = can
    def send(self, frame):
        run_sync(self.can.send(int.from_bytes(frame[:4], "little"), to_js(frame[8:16])))
    def close(self): pass


def install(vbf, vf, can, isotp_new, safe_lock=True):
    import threading
    vbf.threading = types.SimpleNamespace(Event=Event, Thread=Thread, Lock=threading.Lock,
                                          RLock=RLock if safe_lock else threading.RLock)
    vbf.open_isotp = lambda iface, tx, rx: IsoTpSock(isotp_new(tx, rx))
    vbf._raw_can = lambda iface: RawSock(can)
    vbf.iface_is_up = vf.iface_is_up = lambda i: True
    vf._check_iface = lambda i: None
