// Promise-based client for the page <-> worker contract (web-contract.md).
//
//   const rpc = new Rpc(url, {onLog, onTrace, onLost, onCrash});
//   await rpc.ready;                       // {version}
//   const data = await rpc.call('modules', {}, ev => ...);   // ev = event payloads
//   rpc.stop();                            // cancels the running op, bypasses the queue
//
// Errors reject with RpcError carrying the contract's `code`:
// "op" | "blocked" | "adapter" | "cancelled" | "internal".

export class RpcError extends Error {
  constructor(message, code = 'internal', op = '') {
    super(message);
    this.name = 'RpcError';
    this.code = code;
    this.op = op;
  }
}

/** Human sentence for a code, used when the worker gives no message. */
export const CODE_TEXT = {
  op: 'The module refused the request.',
  blocked: 'The send guard refused this request. Nothing was sent to the module.',
  adapter: 'The adapter stopped answering.',
  cancelled: 'Stopped.',
  internal: 'The worker hit an internal error.',
};

export class Rpc {
  /**
   * @param {string} url module worker URL, relative to the page
   * @param {{onLog?:Function,onTrace?:Function,onLost?:Function,onCrash?:Function,onEvent?:Function}} h
   */
  constructor(url, h = {}) {
    this.h = h;
    this.seq = 0;
    this.pending = new Map();
    this.version = null;
    this.dead = false;
    this.ready = new Promise((res, rej) => { this._res = res; this._rej = rej; });
    this.ready.catch(() => {});          // the caller reports it; do not warn twice
    this.worker = new Worker(url, { type: 'module' });
    this.worker.addEventListener('message', e => this._message(e.data));
    this.worker.addEventListener('error', e => {
      // e.message is empty for a module that failed to parse or import.
      this._die(e.message || `worker ${url} failed to load`);
      e.preventDefault();
    });
    this.worker.addEventListener('messageerror', () => this._die('worker sent an unreadable message'));
  }

  _message(m) {
    if (!m || typeof m !== 'object') return;
    switch (m.type) {
      case 'ready':
        this.version = m.version ?? null;
        this._res({ version: this.version });
        return;
      case 'log':
        this.h.onLog?.(String(m.text ?? ''), m.level || 'info');
        return;
      case 'trace':
        this.h.onTrace?.(String(m.line ?? ''));
        return;
      case 'adapter-lost':
        this.h.onLost?.(String(m.message ?? 'adapter lost'));
        return;
      case 'event': {
        const p = this.pending.get(m.id);
        this.h.onEvent?.(m.data, p?.op);
        p?.onEvent?.(m.data);
        return;
      }
      case 'result': {
        const p = this.pending.get(m.id);
        this.pending.delete(m.id);
        p?.resolve(m.data ?? {});
        return;
      }
      case 'error': {
        const p = this.pending.get(m.id);
        this.pending.delete(m.id);
        const code = m.code || 'internal';
        p?.reject(new RpcError(m.message || CODE_TEXT[code] || 'failed', code, p.op));
        return;
      }
      default:
        this.h.onLog?.(`worker sent an unknown message type ${JSON.stringify(m.type)}`, 'warn');
    }
  }

  _die(message) {
    if (this.dead) return;
    this.dead = true;
    const err = new RpcError(message, 'internal');
    this._rej(err);
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
    this.h.onCrash?.(message);
  }

  /** Run one op. `onEvent` receives every `{type:"event"}` payload for this id. */
  call(op, args = {}, onEvent) {
    if (this.dead) return Promise.reject(new RpcError('the worker is not running; reload the page', 'internal', op));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { op, resolve, reject, onEvent });
      this.worker.postMessage({ id, op, args });
    });
  }

  /** Cancel the running op. Has no id: the worker must act on it at once. */
  stop() {
    if (!this.dead) this.worker.postMessage({ op: 'stop' });
  }

  /** Tell the worker the tab is hidden, so its timers survive throttling. No reply. */
  hidden(flag) {
    if (!this.dead) this.worker.postMessage({ op: 'hidden', args: { hidden: flag } });
  }

  get busy() { return this.pending.size > 0; }

  terminate() {
    this.worker.terminate();
    this._die('worker stopped');
  }
}

/**
 * Worker URL. Default is the real worker next to the page; tests and the bench
 * page pass ?worker=<relative path>. Only same-directory relative paths are
 * accepted so a crafted link cannot point the page at someone else's script.
 */
export function workerUrl(search = location.search) {
  const want = new URLSearchParams(search).get('worker');
  if (!want) return 'worker/worker.mjs';
  if (/^[a-z]+:|^\/\//i.test(want) || want.startsWith('/')) {
    throw new Error('?worker must be a relative path');
  }
  return want;
}
