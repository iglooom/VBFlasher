// The Adapter interface the worker and the Python shim use (web-contract.md):
//
//   name; detail; buses; maxRequest; onLost
//   await open(); await close()
//   await isotp(bus, tx, rx) -> {send, recv, flush, close}
//   await broadcast(bus, id, bytes)      bytes = bare UDS payload, 1..7 bytes
//
// Three backends: an STN serial adapter (ELS27 / OBDLink) over Web Serial, a
// gs_usb adapter over WebUSB, and a mock that drives the emulated bench fleet
// so the whole page works without hardware.
import { IsoTp, MAX_ISOTP } from './isotp.mjs';
import { GsUsb } from './gsusb.mjs';
import { StnSerial, StnIsoTp, STN_BUSES } from './stn.mjs';

export const BUS_BITRATE = { 'HS-CAN': 500000, 'MS-CAN': 125000, 'I-CAN': 500000 };
/** Bench adapter wiring: HS = ch0, MS = ch1, I-CAN = ch2. */
export const BUS_CHANNEL = { 'HS-CAN': 0, 'MS-CAN': 1, 'I-CAN': 2 };
/**
 * can0 and can2 share one controller on the bench gs_usb adapter: the last
 * channel started wins, so only one of the two may run at a time.
 */
const SHARED = [0, 2];

/** ISO-TP single frame. Raw CAN backends need the length byte; an STN chip adds its own. */
function singleFrame(data) {
  const d = Uint8Array.from(data);
  if (d.length < 1 || d.length > 7) throw new Error(`a broadcast carries 1 to 7 bytes, not ${d.length}`);
  const f = new Uint8Array(8);
  f[0] = d.length;
  f.set(d, 1);
  return f;
}

class Base {
  constructor({ note = () => {}, busOverride = null } = {}) {
    this.note = note;
    this.busOverride = busOverride;
    this.onLost = null;
    this.lost = false;
    this.conv = null;
  }
  /** busOverride routes every module to one bus (bench wiring). */
  route(bus) {
    const b = this.busOverride || bus;
    if (!this.buses.includes(b)) {
      throw new Error(`${this.name} cannot reach ${b}. Connected buses: ${this.buses.join(', ') || 'none'}.`);
    }
    return b;
  }
  die(message) {
    if (this.lost) return;
    this.lost = true;
    this.onLost?.(message);
  }
}

// --------------------------------------------------------------------------
export class StnAdapter extends Base {
  constructor(port, opts = {}) {
    super(opts);
    this.port = port;
    this.name = 'STN serial adapter';
    this.detail = '';
    // No route to the third bus: the ELS27/OBDLink pins only reach HS and MS.
    this.buses = Object.keys(STN_BUSES);
    this.maxRequest = 2046;
  }

  async open() {
    const s = new StnSerial(this.port, this.note);
    s.onLost = why => { this.die(`adapter lost: ${why}`); };
    try {
      await s.probe();
    } catch (e) {
      if (s.running) await s.close();
      throw e;
    }
    this.stn = s;
    this.name = s.chip;
    this.detail = `${s.baudRate} baud, supply ${s.volts}`;
    this.maxRequest = s.maxRequest;
    return this;
  }

  async close() {
    this.conv?.close();
    this.conv = null;
    const s = this.stn;
    this.stn = null;
    if (s) await s.stop();
  }

  /** Half-duplex: one conversation at a time, so a second call reconfigures. */
  async isotp(bus, tx, rx) {
    if (!this.stn) throw new Error('the adapter is not open');
    this.conv?.close();
    await this.stn.configure(this.route(bus), tx, rx);
    this.conv = new StnIsoTp(this.stn, { note: this.note });
    return this.conv;
  }

  async broadcast(bus, id, data) {
    if (!this.stn) throw new Error('the adapter is not open');
    await this.conv?.settle();
    await this.stn.setBus(this.route(bus));
    // h: carries the id, so the module header (ATSH) stays where it is.
    const hex = [...data].map(x => x.toString(16).padStart(2, '0')).join('').toUpperCase();
    await this.stn.write(`STPX h:${id.toString(16).toUpperCase().padStart(3, '0')},d:${hex},r:0\r`);
    await this.stn.prompt(1000);
  }
}

// --------------------------------------------------------------------------
export class GsUsbAdapter extends Base {
  constructor(dev, opts = {}) {
    super(opts);
    this.dev = dev;
    this.name = 'gs_usb adapter';
    this.detail = '';
    this.buses = [];
    this.maxRequest = MAX_ISOTP;
    this.open_ = false;
  }

  async open() {
    await this.dev.open?.();
    if (this.dev.configuration === null && this.dev.selectConfiguration) await this.dev.selectConfiguration(1);
    await this.dev.claimInterface?.(0);
    this.can = new GsUsb(this.dev, { note: this.note });
    this.can.onLost = e => this.die(`adapter lost: ${e.message}`);
    await this.can.open();
    // A single-channel adapter only offers the bus on channel 0; the user picks
    // which one that is with the bus override.
    this.buses = Object.keys(BUS_CHANNEL).filter(b => BUS_CHANNEL[b] < this.can.channels);
    this.name = [this.dev.manufacturerName, this.dev.productName].filter(Boolean).join(' ') || 'gs_usb adapter';
    this.detail = `${this.can.channels} channel(s), serial ${this.dev.serialNumber ?? '?'}`;
    this.open_ = true;
    return this;
  }

  async close() {
    this.conv?.close();
    this.conv = null;
    this.open_ = false;
    try { await this.can?.close(); } catch { /* unplugged */ }
    try { await this.dev.releaseInterface?.(0); await this.dev.close?.(); } catch { /* unplugged */ }
  }

  /** Start the channel this bus lives on, stopping the one it shares a controller with. */
  async use(bus) {
    const ch = BUS_CHANNEL[bus];
    if (ch >= this.can.channels) throw new Error(`this adapter has no channel ${ch} for ${bus}`);
    if (SHARED.includes(ch)) {
      for (const other of SHARED) {
        if (other !== ch && this.can.started.has(other)) {
          this.note(`stopping channel ${other}: it shares a controller with channel ${ch}`);
          await this.can.stop(other);
        }
      }
    }
    if (!this.can.started.has(ch)) await this.can.start(ch, BUS_BITRATE[bus]);
    return ch;
  }

  async isotp(bus, tx, rx) {
    if (!this.open_) throw new Error('the adapter is not open');
    const b = this.route(bus);
    const ch = await this.use(b);
    this.conv?.close();
    this.conv = this.can.isotp(ch, tx, rx, { note: this.note });
    return this.conv;
  }

  async broadcast(bus, id, data) {
    if (!this.open_) throw new Error('the adapter is not open');
    const ch = await this.use(this.route(bus));
    await this.can.send(ch, id, singleFrame(data), true);
  }

  get errors() { return this.can?.errors ?? 0; }
}

// --------------------------------------------------------------------------
export class MockAdapter extends Base {
  /** @param {object} fleet from ../test/ecu.mjs benchFleet() */
  constructor(fleet, opts = {}) {
    super(opts);
    this.fleet = fleet;
    this.name = 'mock bench fleet';
    this.detail = 'WACM 0x725 (I-CAN), BCM 0x726 (HS-CAN), IPC 0x720 (MS-CAN); no hardware';
    this.buses = Object.keys(fleet.buses);
    this.maxRequest = MAX_ISOTP;
    this.convs = new Set();
  }

  async open() { this.open_ = true; return this; }

  async close() {
    for (const c of this.convs) c.close();
    this.convs.clear();
    this.open_ = false;
  }

  link(bus) {
    const b = this.fleet.buses[bus];
    const subs = new Set();
    const sink = b.add({ rx: (id, data) => { for (const f of subs) f(id, data); } });
    return {
      send: async (id, data) => { b.tx(id, data, sink); },
      add: f => subs.add(f),
      remove: f => { subs.delete(f); if (!subs.size) b.remove(sink); },
    };
  }

  async isotp(bus, tx, rx) {
    if (!this.open_) throw new Error('the adapter is not open');
    const t = new IsoTp(this.link(this.route(bus)), tx, rx, { note: this.note });
    this.convs.add(t);
    const close = t.close.bind(t);
    t.close = () => { this.convs.delete(t); close(); };
    return t;
  }

  async broadcast(bus, id, data) {
    const b = this.fleet.buses[this.route(bus)];
    b.tx(id, singleFrame(data), null);
  }
}

/**
 * Build the adapter the page asked for. `port` is an index into the already
 * permitted ports/devices, so no permission prompt happens in the worker.
 */
export async function connect({ adapter, port = 0, busOverride = null }, { note = () => {}, fleet = null } = {}) {
  if (adapter === 'mock') {
    if (!fleet) {
      const { benchFleet } = await import('../test/ecu.mjs');
      fleet = benchFleet();
    }
    return new MockAdapter(fleet, { note, busOverride }).open();
  }
  if (adapter === 'stn') {
    const ports = await navigator.serial.getPorts();
    const p = ports[port];
    if (!p) throw new Error('no permitted serial port; choose the adapter again');
    return new StnAdapter(p, { note, busOverride }).open();
  }
  if (adapter === 'gsusb') {
    const devs = await navigator.usb.getDevices();
    const d = devs[port];
    if (!d) throw new Error('no permitted gs_usb adapter; choose the adapter again');
    return new GsUsbAdapter(d, { note, busOverride }).open();
  }
  throw new Error(`unknown adapter ${adapter}`);
}
