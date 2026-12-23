// Log panel: the human log and the request/reply trace, side by side behind two
// buttons. A long DTC scan or a poll produces tens of thousands of trace lines,
// so only the tail is in the DOM; the full text is kept for Copy and Download.

import { $, clock, copyText, download, fileStamp } from './dom.js';
import { settings } from './state.js';

const RENDER_LINES = 2000;      // what the <pre> holds; the tail is all anyone reads
const KEEP_LINES = 400_000;     // hard memory bound, ~40 MB of text worst case

class Stream {
  constructor(name) {
    this.name = name;
    this.lines = [];
    this.dropped = 0;
  }

  push(text) {
    for (const line of String(text).split('\n')) this.lines.push(line);
    if (this.lines.length > KEEP_LINES) {
      const cut = this.lines.length - KEEP_LINES;
      this.lines.splice(0, cut);
      this.dropped += cut;
    }
  }

  get text() { return this.lines.join('\n'); }

  clear() { this.lines = []; this.dropped = 0; }
}

export class LogPanel {
  constructor() {
    this.human = new Stream('log');
    this.trace = new Stream('trace');
    this.view = settings.get('logView', 'log');
    this.follow = true;
    this.dirty = false;
    this.frame = 0;

    this.panel = $('logpanel');
    this.body = $('logbody');
    this.count = $('logcount');

    this.panel.hidden = false;
    this.panel.style.setProperty('--log-h', `${settings.get('logHeight', 240)}px`);
    if (settings.get('logCollapsed', false)) this.panel.classList.add('collapsed');
    this._syncCollapse();

    $('logview-log').addEventListener('click', () => this.setView('log'));
    $('logview-trace').addEventListener('click', () => this.setView('trace'));
    $('logcopy').addEventListener('click', () => this.copy());
    $('logsave').addEventListener('click', () => this.save());
    $('logclear').addEventListener('click', () => this.clear());
    $('logfollow').addEventListener('click', () => this.setFollow(!this.follow));
    $('logcollapse').addEventListener('click', () => this.toggleCollapse());

    // Autoscroll stops the moment the user scrolls away from the bottom.
    this.body.addEventListener('scroll', () => {
      const atEnd = this.body.scrollHeight - this.body.scrollTop - this.body.clientHeight < 8;
      if (atEnd !== this.follow) this.setFollow(atEnd, true);
    });

    this._installResize();
    this.setView(this.view);
  }

  // -- writing ------------------------------------------------------------

  info(text) { this.add(text, 'info'); }
  warn(text) { this.add(text, 'warn'); }
  error(text) { this.add(text, 'error'); }

  /** Human log line. Level only changes the prefix: a colourless <pre> stays fast. */
  add(text, level = 'info') {
    const tag = level === 'error' ? '!! ' : level === 'warn' ? ' * ' : '   ';
    this.human.push(`${clock()}${tag}${text}`);
    this._touch('log');
  }

  /** One request/reply line, already formatted by the worker like logs/. */
  addTrace(line) {
    this.trace.push(line);
    this._touch('trace');
  }

  _touch(which) {
    if (which !== this.view) {
      this._renderCount();
      return;
    }
    this.dirty = true;
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      if (this.dirty) this._render();
    });
  }

  // -- view ---------------------------------------------------------------

  get stream() { return this.view === 'trace' ? this.trace : this.human; }

  setView(view) {
    this.view = view === 'trace' ? 'trace' : 'log';
    settings.set('logView', this.view);
    for (const v of ['log', 'trace']) {
      const b = $(`logview-${v}`);
      b.classList.toggle('on', v === this.view);
      b.setAttribute('aria-pressed', String(v === this.view));
    }
    this.body.setAttribute('aria-label', this.view === 'trace' ? 'Request and reply trace' : 'Log');
    this._render();
  }

  setFollow(on, fromScroll = false) {
    this.follow = on;
    const b = $('logfollow');
    b.setAttribute('aria-pressed', String(on));
    b.textContent = on ? 'Following' : 'Paused';
    if (on && !fromScroll) this.body.scrollTop = this.body.scrollHeight;
  }

  _render() {
    this.dirty = false;
    const s = this.stream;
    const tail = s.lines.length > RENDER_LINES ? s.lines.slice(-RENDER_LINES) : s.lines;
    this.body.textContent = tail.join('\n');
    this._renderCount();
    if (this.follow) this.body.scrollTop = this.body.scrollHeight;
  }

  _renderCount() {
    const s = this.stream;
    const total = s.lines.length + s.dropped;
    const shown = Math.min(s.lines.length, RENDER_LINES);
    this.count.textContent = total === 0
      ? 'empty'
      : shown < total
        ? `showing last ${shown} of ${total} lines (all ${total} are in Copy and Download)`
        : `${total} line${total === 1 ? '' : 's'}`;
  }

  // -- actions ------------------------------------------------------------

  async copy() {
    const ok = await copyText(this.stream.text);
    if (!ok) this.add('could not reach the clipboard; use Download instead', 'warn');
  }

  save() {
    const stamp = fileStamp();
    download(`vbflasher-${this.view}-${stamp}.log`, this.stream.text || '(empty)\n');
  }

  clear() {
    this.stream.clear();
    this._render();
  }

  // -- size ---------------------------------------------------------------

  toggleCollapse() {
    const collapsed = this.panel.classList.toggle('collapsed');
    settings.set('logCollapsed', collapsed);
    this._syncCollapse();
    if (!collapsed) this._render();
  }

  _syncCollapse() {
    const collapsed = this.panel.classList.contains('collapsed');
    const b = $('logcollapse');
    b.textContent = collapsed ? 'Show' : 'Hide';
    b.setAttribute('aria-expanded', String(!collapsed));
  }

  _installResize() {
    const handle = $('loghandle');
    const set = px => {
      const h = Math.max(64, Math.min(px, window.innerHeight - 160));
      this.panel.style.setProperty('--log-h', `${Math.round(h)}px`);
      settings.set('logHeight', Math.round(h));
    };
    handle.addEventListener('pointerdown', e => {
      handle.setPointerCapture(e.pointerId);
      const startY = e.clientY;
      const startH = this.panel.getBoundingClientRect().height;
      const move = ev => set(startH - (ev.clientY - startY));
      const up = () => {
        handle.removeEventListener('pointermove', move);
        handle.removeEventListener('pointerup', up);
        this._render();
      };
      handle.addEventListener('pointermove', move);
      handle.addEventListener('pointerup', up);
      e.preventDefault();
    });
    // Keyboard: the handle is a focusable separator, so arrows must work too.
    handle.addEventListener('keydown', e => {
      const step = e.key === 'ArrowUp' ? 24 : e.key === 'ArrowDown' ? -24 : 0;
      if (!step) return;
      set(this.panel.getBoundingClientRect().height + step);
      e.preventDefault();
    });
  }
}
