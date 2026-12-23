// Browser capability checks, kept free of DOM and navigator so they can be
// tested directly in Node as well as in the page.

/**
 * @param {{serial:boolean, usb:boolean, jspi:boolean, mock:boolean}} env
 * @returns {string|null} what is wrong and what to do, or null when usable
 */
export function browserProblem(env) {
  if (!env.jspi) {
    return 'This browser cannot run the Python core: it has no WebAssembly stack switching (JSPI). '
      + 'Use Chrome or Edge 137 or newer.';
  }
  if (!env.serial && !env.usb) {
    return 'This browser has no Web Serial and no WebUSB, so no adapter can be opened. '
      + 'Use Chrome or Edge on Windows, macOS or Linux.';
  }
  if (!env.serial) {
    return 'This browser has no Web Serial: ELS27 and OBDLink adapters cannot be opened. '
      + 'gs_usb over WebUSB still works.';
  }
  if (!env.usb) {
    return 'This browser has no WebUSB: gs_usb adapters cannot be opened. '
      + 'ELS27 and OBDLink over Web Serial still work.';
  }
  return null;
}

/** Which adapter types this browser could open at all. */
export function usableAdapters(env) {
  const out = [];
  if (env.serial) out.push('stn');
  if (env.usb) out.push('gsusb');
  if (env.mock) out.push('mock');
  return out;
}

export function liveEnv(mock) {
  return {
    serial: Boolean(globalThis.navigator?.serial),
    usb: Boolean(globalThis.navigator?.usb),
    jspi: typeof WebAssembly !== 'undefined' && Boolean(WebAssembly.Suspending),
    mock: Boolean(mock),
  };
}
