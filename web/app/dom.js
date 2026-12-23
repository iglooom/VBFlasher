// Tiny DOM and formatting helpers. No framework: the tables are the only thing
// big enough to need care, and they are built once and patched in place.

/** el('td', {class:'mono', text:'00'}) -> HTMLElement */
export function el(tag, props = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'text') n.textContent = String(v);
    else if (k === 'class') n.className = v;
    else if (k === 'html') throw new Error('refusing to set innerHTML');
    else if (k === 'on') for (const [ev, fn] of Object.entries(v)) n.addEventListener(ev, fn);
    else if (v === true) n.setAttribute(k, '');
    else n.setAttribute(k, String(v));
  }
  for (const c of kids.flat()) if (c !== null && c !== undefined) n.append(c);
  return n;
}

export const $ = id => document.getElementById(id);

/** Labelled control, so every input has a real <label for>. */
let uid = 0;
export function field(labelText, control, opts = {}) {
  control.id ||= `f${++uid}`;
  const lab = el('label', { for: control.id, text: labelText });
  const wrap = el('span', { class: 'grp' + (opts.grow ? ' grow' : '') }, lab, control);
  if (opts.after) wrap.append(opts.after);
  return wrap;
}

export function button(text, onclick, opts = {}) {
  const b = el('button', { type: 'button', text, ...opts.attrs }, []);
  if (opts.class) b.className = opts.class;
  b.addEventListener('click', onclick);
  return b;
}

/** 0x726 -> "726" */
export const hex3 = n => n.toString(16).toUpperCase().padStart(3, '0');
export const hex4 = n => n.toString(16).toUpperCase().padStart(4, '0');

/** "0A1B" -> "0A 1B", for reading long payloads at arm's length. */
export const spaced = h => (h ? h.match(/.{1,2}/g).join(' ') : '');

export const clock = (d = new Date()) =>
  `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;

export function bytesText(n) {
  if (n === null || n === undefined) return '';
  return n >= 1 << 20 ? `${(n / (1 << 20)).toFixed(1)} MB` : `${Math.round(n / 1024)} kB`;
}

/** Download a blob without leaving the page. */
export function download(name, text, type = 'text/plain') {
  const url = URL.createObjectURL(new Blob([text], { type: `${type};charset=utf-8` }));
  const a = el('a', { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/** CSV cell quoting (Excel dialect), used by the DTC export. */
export const csv = rows =>
  rows.map(r => r.map(c => {
    const s = c === null || c === undefined ? '' : String(c);
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }).join(',')).join('\r\n') + '\r\n';

/** Stored times are ISO/UTC so they sort; people and file names get local time. */
export const localTime = (when = new Date()) => {
  const d = new Date(when);
  return new Date(d - d.getTimezoneOffset() * 60000).toISOString().slice(0, 19).replace('T', ' ');
};
export const fileStamp = when => localTime(when).replace(' ', 'T').replaceAll(':', '-');
