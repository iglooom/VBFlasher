// VBFs by part number from the IDS part-search service.
//
// The page may only talk to its own server, so requests go to ids/ next to it,
// which that server passes on (stage.py --serve does; see web/README.md for
// nginx). Verified files are kept in Cache Storage, so an SBL is there offline
// after its first use. Checking the content is the caller's job.
const BASE = '../ids/';
const STORE = 'vbflasher-vbf';
export const MAX_CHECKED = 64 << 20;       // larger files go straight to disk, unchecked

const PN = /^[A-Z0-9]{3,6}-[A-Z0-9]{3,8}-[A-Z0-9]{1,5}$/;
const fail = message => Object.assign(new Error(message), { code: 'op' });

export function partNumber(text) {
  const pn = String(text ?? '').trim().replace(/\.vbf$/i, '').toUpperCase();
  if (!PN.test(pn)) throw fail(`"${text}" is not a part number (expected e.g. DV6T-14C097-AB)`);
  return pn;
}

export class VbfFiles {
  /** @param {{fetch:Function, url:(p:string)=>string, caches?:CacheStorage}} env */
  constructor({ fetch, url, caches }) { Object.assign(this, { fetch, url, caches }); }

  store() { return this.caches ? this.caches.open(STORE) : null; }

  async ask(path) {
    try {
      return await this.fetch(this.url(BASE + path), {
        cache: 'no-store', headers: { Accept: 'application/json, application/octet-stream' },
      });
    } catch (e) {
      throw fail(`the download service cannot be reached (${e.message})`);
    }
  }

  /** A 404 from the service is JSON; anything else means ids/ is not passed on. */
  async missing(r) {
    if (r.status !== 404) throw fail(`the download service answered HTTP ${r.status}`);
    const j = await r.json().catch(() => null);
    if (!j || typeof j !== 'object') throw fail('this server does not pass ids/ on to the download service');
  }

  /**
   * @returns {Promise<{pn, bytes, source}|{pn, large:true, size, href}>}
   *   source: 'cache' | 'IDS' | 'FDRS'
   */
  async get(text, { progress = () => {}, cancelled = () => false } = {}) {
    const pn = partNumber(text);
    const hit = await (await this.store())?.match(pn);
    if (hit) return { pn, bytes: new Uint8Array(await hit.arrayBuffer()), source: 'cache' };

    let path = `file/${pn}`, source = 'IDS';
    let r = await this.ask(path);
    if (!r.ok) {
      await this.missing(r);
      const list = await this.ask(`api/fdrs/${pn}`);
      if (!list.ok) await this.missing(list);
      const objects = list.ok ? (await list.json()).objects ?? [] : [];
      const vbf = objects.filter(o => /^vbf$/i.test(o.extension) && /^[\w.-]+$/.test(o.blob_name))
        .sort((a, b) => (a.timestamp_utc < b.timestamp_utc ? 1 : -1))[0];
      if (!vbf) throw fail(`${pn}: the download service does not have this part number`);
      path = `fdrs/${vbf.blob_name}`;
      source = 'FDRS';
      if (vbf.size > MAX_CHECKED) return { pn, large: true, size: vbf.size, href: BASE.slice(3) + path };
      r = await this.ask(path);
      if (!r.ok) throw fail(`${pn}: the download service answered HTTP ${r.status}`);
    }

    const size = Number(r.headers.get('Content-Length')) || 0;
    if (size > MAX_CHECKED) {
      await r.body.cancel();
      return { pn, large: true, size, href: BASE.slice(3) + path };
    }
    const parts = [];
    let got = 0;
    const reader = r.body.getReader();
    for (;;) {
      if (cancelled()) { await reader.cancel(); throw Object.assign(new Error('Stopped.'), { code: 'cancelled' }); }
      const { value, done } = await reader.read();
      if (done) break;
      got += value.length;
      if (got > MAX_CHECKED) { await reader.cancel(); return { pn, large: true, size: got, href: BASE.slice(3) + path }; }
      parts.push(value);
      progress(got, size);
    }
    if (size && got !== size) throw fail(`${pn}: the download stopped at ${got} of ${size} bytes`);
    const bytes = new Uint8Array(got);
    let at = 0;
    for (const p of parts) { bytes.set(p, at); at += p.length; }
    return { pn, bytes, source };
  }

  /** Keep a file the caller has verified. */
  async keep(pn, bytes) { await (await this.store())?.put(pn, new Response(bytes)); }
  async forget(pn) { await (await this.store())?.delete(pn); }
}
