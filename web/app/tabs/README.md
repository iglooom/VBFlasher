# Tab modules

Every tab is a plain ES module under `web/app/tabs/`. `main.js` imports the
finished ones into its `TABS` list; nothing half-built is listed, so the page
never shows a tab that does not work.

```js
export const id = 'dtc';        // unique, used for element ids and the remembered tab
export const title = 'DTCs';    // the label on the tab button

export function create(ctx) {
  return {
    element,          // the tab's root node; main.js wraps it in a role=tabpanel
    onShow?()  {},    // this tab became visible
    onHide?()  {},    // another tab took over
  };
}
```

`create` is called once, at start-up, before any connection exists. It must not
talk to the worker; wait for `onShow` or a `ctx.on('connect')` event.

`main.js` adds the class `tabroot` to `element`, which makes it a full-height
flex column. Put the controls first, then the scrolling results area with
`class="tablewrap"` (or a `DataTable`), then the hint line: the results area
grows and the panel never leaves a blank strip under a short table.

## `ctx`

| member | what it does |
|---|---|
| `run({label, op, args, onEvent, write, quiet})` | runs one worker op with the shared job state: refuses when a job is already running or nothing is connected, shows the label in the top bar, routes errors to the status line and the log. Resolves with the op's result, or `undefined` when it was refused, failed or stopped. `write:true` adds the wake lock, the leave-page warning and the refusal to start while the tab is hidden. |
| `rpc` | the raw client, for ops that must not take the job slot. Prefer `run`. |
| `log` | `.info/.warn/.error(text)` for the human log; the trace comes from the worker. |
| `status(text, cls)` | one-line result next to the job label. `cls`: `''`, `'ok'`, `'bad'`, `'warn'`. |
| `confirm(opts)` / `tell(title, lead, note)` | the shared dialog (see `dialog.js`). |
| `module()` | the selected module `{txid, rxid?, name, short, bus}`, or `null`. |
| `moduleArg()` | the same thing reduced to the contract's `{txid, rxid?}`, or `null`. |
| `setModule(txid)` | change the top bar's selection. |
| `modules()` | every module profile the worker reported. |
| `reach(bus)` | `null` when the connected adapter can reach that bus, else why not. |
| `buses()` | the buses the page can actually talk on right now. |
| `state` | shared state: `connected`, `busy`, `buses`, `busOverride`, `defs`, `ident`. |
| `on(event, fn)` | `connect`, `disconnect`, `module`, `modules`, `defs`, `busy`. Returns an unsubscribe function. |
| `settings` | `get(key, dflt)` / `set(key, value)`, persisted in localStorage. |

## House rules for a tab

- Validate input before calling `run`, and say what is wrong in the status line.
- Confirm every write with `ctx.confirm`, showing module, bus, F111 when known
  and old → new bytes. The dialog's default button is Cancel.
- Work without the definitions database; names and descriptions are extra.
- Fixed column widths in tables, so arriving results do not move the layout.
