// Backups. Every configuration or central-configuration read is stored in
// IndexedDB before a write of that module can start, and offered as a file.
//
// The contract addendum is explicit: Python does not check that a backup
// exists, the page must. `requireBackup()` is that gate — it refuses the write
// when nothing was read from this module in this session, or when storage
// itself failed, and says which it was.

import { el, button, download, hex3, localTime, fileStamp } from './dom.js';
import { confirmDialog } from './dialog.js';

const DB = 'vbflasher';
const STORE = 'backups';
const VERSION = 1;

/** One id per page load: a backup from a previous session is not good enough. */
export const SESSION = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

let dbPromise = null;

function open() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (!globalThis.indexedDB) {
      reject(new Error('this browser has no IndexedDB, so backups cannot be stored'));
      return;
    }
    const req = indexedDB.open(DB, VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        const os = db.createObjectStore(STORE, { keyPath: 'id', autoIncrement: true });
        os.createIndex('txid', 'txid');
        os.createIndex('when', 'when');
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB refused to open'));
    req.onblocked = () => reject(new Error('another tab is holding the backup database open'));
  });
  dbPromise.catch(() => { dbPromise = null; });
  return dbPromise;
}

function tx(db, mode, fn) {
  return new Promise((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const out = fn(t.objectStore(STORE));
    t.oncomplete = () => resolve(out.result ?? out);
    t.onerror = () => reject(t.error ?? new Error('the backup store rejected the write'));
    t.onabort = () => reject(t.error ?? new Error('the backup store aborted'));
  });
}

/**
 * @param {{kind:'config'|'ccc', txid:number, short:string, name:string,
 *          f111?:string|null, vin?:string|null, defId?:string|null,
 *          values?:object, image?:string, note?:string}} rec
 * @returns {Promise<object>} the stored record, with id and when
 */
export async function save(rec) {
  const db = await open();
  const full = { ...rec, when: new Date().toISOString(), session: SESSION };
  const id = await tx(db, 'readwrite', os => os.add(full));
  return { ...full, id };
}

export async function list({ txid = null, kind = null } = {}) {
  const db = await open();
  const all = await tx(db, 'readonly', os => os.getAll());
  return all
    .filter(r => (txid === null || r.txid === txid) && (kind === null || r.kind === kind))
    .sort((a, b) => (a.when < b.when ? 1 : -1));
}

export async function get(id) {
  const db = await open();
  return tx(db, 'readonly', os => os.get(id));
}

export async function remove(id) {
  const db = await open();
  return tx(db, 'readwrite', os => os.delete(id));
}

/** Newest backup of this module from this page load, or null. */
export async function latestForSession(txid, kind) {
  const all = await list({ txid, kind });
  return all.find(r => r.session === SESSION) ?? null;
}

export const fileName = rec =>
  `vbflasher-${rec.kind}-${rec.short || hex3(rec.txid)}-`
  + `${fileStamp(rec.when)}.json`;

export const fileText = rec => `${JSON.stringify(rec, null, 1)}\n`;

export function downloadBackup(rec) {
  download(fileName(rec), fileText(rec), 'application/json');
}

export const summary = rec => (rec.kind === 'ccc'
  ? `${(rec.image?.length ?? 0) / 2} bytes`
  : `${Object.keys(rec.values ?? {}).length} DID(s)`);

/**
 * The write gate. Resolves with the backup record, or null after telling the
 * user why the write will not start.
 *
 * @param {object} ctx the tab context (for status and log)
 * @param {{txid:number, name:string}} mod
 * @param {'config'|'ccc'} kind
 */
export async function requireBackup(ctx, mod, kind) {
  let rec;
  try {
    rec = await latestForSession(mod.txid, kind);
  } catch (e) {
    await confirmDialog({
      title: 'No backup, no write',
      lead: `The backup store is not working: ${e.message}.`,
      note: 'Nothing will be written. Save the values to a file by hand first, or use a '
        + 'browser profile where storage is allowed (private windows often refuse it).',
      confirmText: 'Close',
      single: true,
    });
    ctx.status('Write refused: backups cannot be stored.', 'bad');
    return null;
  }
  if (!rec) {
    await confirmDialog({
      title: 'No backup, no write',
      lead: `Nothing has been read from ${mod.name} in this session, so there is no backup `
        + 'to go back to.',
      note: kind === 'ccc'
        ? 'Read the CCC from the module first. A file loaded from disk is not a backup of '
          + 'this module.'
        : 'Press "Read shown DIDs" first. Values loaded from an XML file are not a backup '
          + 'of this module.',
      confirmText: 'Close',
      single: true,
    });
    ctx.status('Write refused: no backup of this module from this session.', 'bad');
    return null;
  }
  return rec;
}

/** A row for the write dialog: what the backup is, with a Download button. */
export function backupRow(rec) {
  const wrap = el('p', { class: 'grp' },
    el('span', { text: `Backup: ${summary(rec)} read at ${localTime(rec.when).slice(11)}` }),
    button('Download backup', () => downloadBackup(rec)));
  return wrap;
}

/** The small list: reload or download what was stored. */
export async function openList(ctx, { txid = null, kind = null, onLoad = null } = {}) {
  let recs;
  try {
    recs = await list({ txid, kind });
  } catch (e) {
    await confirmDialog({
      title: 'Backups', lead: `The backup store is not working: ${e.message}.`,
      confirmText: 'Close', single: true,
    });
    return;
  }
  const box = el('div', { class: 'backuplist' });
  if (!recs.length) {
    box.append(el('p', { class: 'note', text: 'Nothing stored yet. Every read is kept here.' }));
  }
  for (const r of recs.slice(0, 50)) {
    const row = el('div', { class: 'backuprow' },
      el('span', { class: 'mono', text: `${localTime(r.when)}` }),
      el('span', { text: `${r.kind}  ${r.short || hex3(r.txid)}` }),
      el('span', { class: 'note', text: `${summary(r)}${r.f111 ? `  F111 ${r.f111}` : ''}` }),
      el('span', { class: 'note', text: r.session === SESSION ? 'this session' : '' }),
      button('Download', () => downloadBackup(r)));
    if (onLoad) {
      row.append(button('Load into the editor', async () => {
        const full = await get(r.id);
        onLoad(full);
        document.getElementById('dlg').close();
      }));
    }
    box.append(row);
  }
  await confirmDialog({
    title: 'Backups stored in this browser',
    lead: 'Every configuration or CCC read is stored here before a write is allowed. '
      + 'They live in this browser only — download the ones you care about.',
    extra: box,
    confirmText: 'Close',
    single: true,
  });
}
