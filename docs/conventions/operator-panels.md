# Operator views convention

This written convention gives the operator one interaction model for an
extension's browsing views and forms in ordinary Pi, in the editor slot below
the native transcript. It is not shared code. Each extension implements the
views it owns with its own code, on Pi's public `@earendil-works/pi-tui`
components, and no runtime module is shared across extensions. Each owner keeps
its operations, its store, its approvals, and its validation. An extension's
view of one agent's data in the Agent app follows the separate
[agent views](agent-views.md) convention.

## Building blocks

An extension builds its views from Pi's components where they fit:

- `SelectList` for lists and for the More menu;
- `Input` and `Editor` for text fields;
- `Markdown` for Markdown;
- `truncateToWidth`, `visibleWidth`, `wrapTextWithAnsi`, and `sliceByColumn`
  for width;
- `matchesKey` and `Key` for keys.

A view inside `ctx.ui.custom` renders a bounded number of rows itself. Pi's
`ScrollView` scrolls only inside Pi's root layout, so a reader in a view keeps
its own offset. The rest of a view (its title row, key row, More menu, Escape
order, and pointer routing) is the extension's own small code, written to the
rules below.

## View shape

Each extension declares these types in its own code.

```ts
type NoticeKind = "info" | "success" | "warning" | "error" | "pending";

/** The session or conversation a view acts on, as the operator recognises it. */
interface ViewTarget {
  readonly id: string;
  readonly label: string;
}

interface Action {
  readonly id: string;
  /** Names the effect. */
  readonly label: string;
  readonly description?: string;
  /** Why the action cannot run now. It stays listed and explains itself. */
  readonly disabled?: string;
  /** A pi-tui key id such as "enter" or "ctrl+o", or one printable character. */
  readonly key?: string;
  /** Key-row wording when the label is long. */
  readonly short?: string;
  /** On the key row while it fits; other actions are listed in More. */
  readonly primary?: boolean;
  readonly tone?: "accent" | "danger";
  run(): void;
}

/** Keys the view handles itself in its current focus, shown before its actions. */
interface KeyHint {
  readonly keys: readonly string[];
  readonly label: string;
  /** Lower numbers stay on a short row longer; 0 never leaves it. */
  readonly priority?: number;
}

interface ViewHost {
  readonly theme: Theme;
  /** Every effect of the view acts on this target; it never changes. */
  readonly target: ViewTarget;
  /** Aborted when the view is left. */
  readonly signal: AbortSignal;
  requestRender(): void;
  notify(text: string, kind?: NoticeKind): void;
  /** Open a nested view with its own host and signal. */
  push(open: (host: ViewHost) => View): void;
  /** Leave this view; the first view leaves the host. */
  back(): void;
  /** Return to the conversation, then run `then`. */
  close(then?: () => unknown): void;
}

interface View {
  readonly title: string;
  focused?: boolean;
  render(width: number, height: number): string[];
  /** True when the key was consumed. */
  handleInput(data: string): boolean;
  handleMouse?(event: TuiMouseEvent): TuiMouseEventResult | undefined;
  actions?(): readonly Action[];
  keys?(): readonly KeyHint[];
  /** True while a text field has focus. */
  editing?(): boolean;
  /** Leave an edit or a region; false lets the host continue the Escape order. */
  escape?(): boolean;
  /** Move focus to the next or previous region; false at the edge. */
  focusNext?(backward: boolean): boolean;
  focusEdge?(backward: boolean): void;
  invalidate?(): void;
  dispose?(): void;
}
```

- **View.** A view renders exactly the rows it is given and consumes only the
  keys and pointer events it owns. The host reads `actions()`, `keys()`, and
  `editing()` again at every render and every invocation, so a stale render
  cannot run a replaced action.
- **Host.** Late answers check the view's signal and are dropped. A nested view
  gets its own signal, so its late answers cannot reach the view beneath it.
- **Actions.** Selection, focus, and hover never run an action. Its key, a
  click on its key-row control, or its More entry runs it, through the same
  function. A disabled action stays listed with its reason.

## Interaction rules

- **One view per command.** A command opens its own view alone under its
  title, with no tabs for other owners' views.
- **Title row.** The view's title and the bound target. A nested view adds a
  muted trail row. Neither row holds commands.
- **Key row.** The last row is the primary command surface. Each control reads
  `<key> <label>`, the key in the accent colour and the label quieter. The
  view's own keys come first, then primary actions that have a key, then host
  controls such as Expand on Pi's `app.tools.expand` key, then `x more`, then
  the Escape control last, labelled with what Escape does now (`clear`,
  `list`, `cancel`, `back`, `close`).
- **One key, one meaning.** One key never means two things in one focus: an
  action whose key the view's current hints claim moves into More without that
  key, and the hint keeps the key.
- **Clicks.** A click on a control runs what its key runs. A control with
  several keys (`↑↓ select`, `pgup/pgdn read`) has one target per key; gaps do
  nothing. Only completed left clicks and wheel turns without modifiers act,
  and only at the size last drawn; presses and drags stay native text
  selection.
- **More.** When the row is short, controls leave it by priority into More,
  which lists every control the row does not show, one entry per key of a
  multi-key control, and every action without a key, each with its key. Basic
  navigation, More, and the way out stay on the row. `x` opens More. While a
  text field has focus every printable key is text, so the row shows `ctrl+n`
  for More, and `ctrl+n` opens and closes it from any focus.
- **Escape order.** Escape closes More, then lets the view leave an edit, then
  runs the view's action whose key is `escape` (a Cancel), then leaves a nested
  view, then leaves the view.
- **Focus and reading.** Tab moves through the view's regions. `/` moves to a
  list's search field. PageUp and PageDown read. In fullscreen mode a view in
  the editor slot sets `capturesViewportInput`, so Pi gives these keys to the
  view instead of the transcript; a focused overlay receives them already.
- **Text input.** While a text field has focus it takes every printable key,
  and the row lists only the keys that work there. Without a focused text
  field, keys of the view's current hints reach the view first; only unclaimed
  keys run an action, then `x` opens More, then the view's remaining keys.
- **Failure.** A view that fails while drawing or answering costs only itself:
  its host shows the reason in its place.
- **Approval.** An owner that shows an artifact for approval shows the complete
  artifact in the review view before its effect-labelled final action.

### Browsers and forms

- **Browser.** Search, scopes, a list, and the selected item's detail. The
  detail sits beside the list at 90 columns or more and opens as its own nested
  view below that, from Right or Enter when no action takes Enter. Item actions
  open nested views from the visible detail, so Cancel returns to the same
  record. The detail re-resolves its record by key on every render and action,
  so a refreshed record shows its current state and a removed record explains
  itself instead of acting on another.
- **Form.** Staged fields with one owner call on the effect-labelled submit.
  Enter moves to the next field and submits from the last; the newline keys
  break lines in a multi-line field; Tab moves between fields. Cancel and
  Escape run the same cancel and send nothing. A validation problem or an owner
  refusal keeps every staged field and shows the reason.
- **Programmatic text.** A value set into a text field by code is single-line
  text, not terminal input: terminal escape sequences and non-whitespace
  control characters are removed before insertion, and the cursor follows the
  inserted text.

## Ordinary Pi

Each owner's command opens its own view with `ctx.ui.custom` in the editor slot
below the native transcript. The editor's draft returns when the view closes,
and a close continuation runs after Pi restores the editor, so a command whose
own UI opens next, or text placed in the editor, sees the real editor.

- Opening is a harmless read: it shows content and performs no owner effect.
  Commands that start work, such as `/evo`, are not views.
- A view does not need its own command. In fullscreen, the footer's model and level segments
  open Model, `+N` opens Statuses, and [status cells](status-keys.md#rules) run the matching
  extension command without arguments. The footer adds no navigation labels or menu.
- A second open request while the owner's view opens or shows changes nothing.
  A session shutdown closes an open view.
- Presentation code loads when the view opens, not when the extension factory
  runs. No render path or selection handler starts an import.
- State that should survive closing and reopening, such as a query and a
  selection, belongs to the extension instance, not to the view.

Owners: jobs (`/jobs`), stash (`/stash`), clipboard (`/clipboard`), markdown
(`/markdown`), pillars (`/pillars browse`), policy (`/policy`), and statusline
(`/statuses` and the Model view).

## Verification

Owners verify view interaction and imports without side effects. Tests do not
import another slice's source. `scripts/check-slices.mts` enforces the
repository's import boundary and names its exceptions.
