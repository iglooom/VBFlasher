// Remembered settings and the small amount of shared state the tabs read.
//
// Settings live in localStorage under one prefix so clearing them is one line in
// the console. Anything a user would be annoyed to retype belongs here; nothing
// that could make the next session talk to the wrong module without being seen
// in the top bar.

const PREFIX = 'vbflasher.';

export const settings = {
  get(key, dflt = null) {
    try {
      const raw = localStorage.getItem(PREFIX + key);
      return raw === null ? dflt : JSON.parse(raw);
    } catch {
      return dflt;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(PREFIX + key, JSON.stringify(value));
    } catch {
      /* private mode or full quota: settings are a convenience, not a feature */
    }
  },
};

/** Minimal event bus. Events: connect, disconnect, module, defs, busy, modules. */
export class Bus {
  constructor() { this.map = new Map(); }

  on(name, fn) {
    if (!this.map.has(name)) this.map.set(name, new Set());
    this.map.get(name).add(fn);
    return () => this.map.get(name).delete(fn);
  }

  emit(name, arg) {
    for (const fn of this.map.get(name) ?? []) {
      try {
        fn(arg);
      } catch (e) {
        console.error(`listener for ${name} failed`, e);
      }
    }
  }
}

export const BUSES = ['HS-CAN', 'MS-CAN', 'I-CAN'];

/** Pin wording used in the top bar and in every "cannot reach" message. */
export const BUS_PINS = {
  'HS-CAN': 'pins 6/14',
  'MS-CAN': 'pins 3/11',
  'I-CAN': 'not on the OBD connector',
};
