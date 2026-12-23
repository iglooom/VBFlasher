// Timers that keep running when the tab is hidden.
//
// Chrome clamps setTimeout in a hidden page (and its dedicated workers) to 1 s,
// and after five minutes to once a minute. An ISO-TP STmin wait or a 0x78
// "please wait" poll delayed that far breaks a transfer, so every delay in the
// transport goes through here instead of calling setTimeout directly.
//
// While hidden, a MessageChannel ping chain drives the same deadline list.
// postMessage tasks are not timer tasks, so throttling does not touch them.
// The chain only spins while a deadline is less than SPIN_AHEAD ms away, so a
// long idle wait still costs nothing.
const SPIN_AHEAD = 1000;

export const now = () => (typeof performance === 'object' ? performance.now() : Date.now());

const chan = new MessageChannel();
const pending = new Set();                 // {due, fire}
let hidden = false, timer = null, spinning = false;

/** The page tells the worker when it goes to the background. */
export function setHidden(flag) {
  hidden = !!flag;
  schedule();
}
export const isHidden = () => hidden;

function fire() {
  const t = now();
  for (const e of [...pending]) {
    if (e.due <= t + 0.5) { pending.delete(e); e.fire(); }
  }
  schedule();
}

function spin() {
  if (!pending.size) { spinning = false; return; }
  fire();
  const soon = [...pending].some(e => e.due - now() < SPIN_AHEAD);
  if (hidden && soon) chan.port2.postMessage(0);
  else spinning = false;
}
chan.port1.onmessage = spin;
chan.port1.unref?.();                      // never keep a Node test process alive

function schedule() {
  if (timer !== null) { clearTimeout(timer); timer = null; }
  if (!pending.size) return;
  let next = Infinity;
  for (const e of pending) next = Math.min(next, e.due);
  const left = Math.max(0, next - now());
  timer = setTimeout(fire, left);
  timer?.unref?.();
  if (hidden && !spinning && left < SPIN_AHEAD) { spinning = true; chan.port2.postMessage(0); }
}

/** Run `fn` after `ms`; returns a cancel function. */
export function after(ms, fn) {
  const e = { due: now() + Math.max(0, ms), fire: fn };
  pending.add(e);
  schedule();
  return () => { if (pending.delete(e)) schedule(); };
}

export function sleep(ms) {
  if (!(ms > 0)) return Promise.resolve();
  return new Promise(res => after(ms, res));
}

/** Resolve `p`, or `undefined` once `ms` has passed. Always cancels the timer. */
export function withTimeout(p, ms) {
  return new Promise(res => {
    const cancel = after(ms, () => res(undefined));
    p.then(v => { cancel(); res(v); }, () => { cancel(); res(undefined); });
  });
}

/** Test hook: how many deadlines are waiting. */
export const pendingCount = () => pending.size;
