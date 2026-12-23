// One confirm dialog for the whole page. Default focus is Cancel, Escape
// cancels, and focus goes back to whatever opened it.

import { $, el } from './dom.js';

// The page has one <dialog>, and its `close` event arrives later, as a task. If
// another confirmation has opened by then, the event belongs to the older one
// and must not cancel the newer. `settle` is the confirmation now waiting for an
// answer; every one is answered exactly once.
let settle = null;

/**
 * @param {{title:string, lead?:string, rows?:Array<[string,string]>, diff?:string,
 *          note?:string, danger?:boolean, confirmText?:string, ack?:string}} o
 *   rows  - label/value pairs (module, bus, F111, ...)
 *   diff  - preformatted "old -> new" block
 *   ack   - when set, a checkbox with this text must be ticked before OK enables
 * @returns {Promise<boolean>}
 */
export function confirmDialog(o) {
  const dlg = $('dlg');
  // Two confirmations at once would hide one of them: the older, if still open,
  // is cancelled; if already answered, it keeps that answer.
  if (settle) {
    const answered = !dlg.open;
    if (!answered) dlg.close();
    settle(answered && dlg.returnValue === 'ok');
  }

  const prev = document.activeElement;
  const body = $('dlg-body');
  const ackBox = $('dlg-ack');
  const ackCheck = $('dlg-ack-box');
  const ok = $('dlg-ok');
  const cancel = $('dlg-cancel');

  $('dlg-title').textContent = o.title;
  body.replaceChildren();
  if (o.lead) body.append(el('p', { text: o.lead }));
  if (o.rows?.length) {
    const dl = el('dl');
    for (const [k, v] of o.rows) {
      if (v === null || v === undefined || v === '') continue;
      dl.append(el('dt', { text: k }), el('dd', { text: String(v) }));
    }
    body.append(dl);
  }
  if (o.diff) body.append(el('pre', { class: 'diff', text: o.diff }));
  if (o.list?.length) {
    const ul = el('ul', { class: 'dlglist' });
    for (const line of o.list) ul.append(el('li', { text: line }));
    body.append(ul);
  }
  if (o.extra) body.append(o.extra);
  if (o.note) body.append(el('p', { class: o.danger ? 'bad' : 'warn', text: o.note }));

  ok.textContent = o.confirmText || 'Confirm';
  ok.className = o.danger ? 'danger' : '';
  cancel.textContent = 'Cancel';
  cancel.hidden = Boolean(o.single);

  const hasAck = Boolean(o.ack);
  ackBox.hidden = !hasAck;
  ackCheck.checked = false;
  $('dlg-ack-text').textContent = o.ack || '';
  ok.disabled = hasAck;
  const onAck = () => { ok.disabled = !ackCheck.checked; };
  ackCheck.addEventListener('change', onAck);

  return new Promise(resolve => {
    const onClose = () => {
      if (!dlg.open) finish(dlg.returnValue === 'ok');   // open = a late event of the previous one
    };
    const finish = accepted => {
      if (settle !== finish) return;
      settle = null;
      dlg.removeEventListener('close', onClose);
      ackCheck.removeEventListener('change', onAck);
      if (prev && prev.isConnected) prev.focus();
      resolve(accepted);
    };
    settle = finish;
    dlg.addEventListener('close', onClose);
    dlg.returnValue = '';
    dlg.showModal();
    (o.single ? ok : cancel).focus();         // Enter on an untouched dialog cancels
  });
}

/** Message with a single Close button, for "nothing to do" situations. */
export function tellDialog(title, lead, note) {
  return confirmDialog({ title, lead, note, confirmText: 'Close', single: true })
    .then(() => undefined);
}
