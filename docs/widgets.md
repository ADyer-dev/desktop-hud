# Widgets: registry, menu, minimize, settings sheet, toasts

Every HUD window (`<section class="win" data-win="<name>" id="w-<name>">`) is a widget. Each widget gets these features without extra code:

- A minimize control. Framed windows show `−` in the bar. A window without a bar (the clock), or a window whose style hides the bar (now playing as an overlay), shows a small round `−` when you point at it.
- A minimized widget becomes a round icon button, like the notifications bell. A click restores it. A drag moves it. The layout store saves the state as `layout._min = { <name>: true }`.
- A right-click menu with 4 items: `Settings…`, `Minimize` (or `Restore`), `Reset position` and `Hide widget`. A right-click on a widget never opens the Windows desktop menu.
- A settings sheet. The sheet shows a status line first, then the widget's own settings, then content that the widget draws itself.

The settings cog (`#w-settings`) is not a widget.

Code: `wallpaper/js/widgets.js`, `wallpaper/js/toast.js`, `wallpaper/js/windows.js` (minimize state), `companion/src/widget-config.js`.

## Register a widget

Call `register` from the widget's own file, when the file loads. Do not call it from `start()`, because the global settings panel reads the registry when it builds.

```js
HUD.widgets.register('clock', {
  title: 'Clock',                        // menu title and sheet title
  icon: HUD.widgets.ICONS.clock,         // svg path data, 24 px grid, stroked
  settings: ['clock_24h', 'clock_seconds'],
  status: () => ({ state: 'ok', text: 'Local time, Europe/Berlin' }),
  render(el) { /* optional: fill the sheet's own area; runs each time the sheet opens */ },
});
```

| Field | Default | Meaning |
|---|---|---|
| `title` | `BUILTIN` title, or the `.win-title` text | The name in the menu and in the sheet. |
| `icon` | `ICONS[name]`, or a generic square | The glyph on the minimized button. |
| `settings` | `[]` | Entries for the sheet. See [Settings entries](#settings-entries). |
| `status()` | Companion connected or offline | Returns `{ state: 'ok' \| 'warn' \| 'off', text }`. The sheet calls it 1 time per second while it is open. |
| `render(el)` | none | Fills the sheet's custom area, for example the calendar accounts editor (`calendar.js`). It can return a cleanup function. The sheet runs it 1 time when it closes. An `<input>` or `<textarea>` in this area also takes relayed keys (Wallpaper Engine). A relayed `Enter` reaches the box as a bubbling `sheet-enter` event, so listen for `sheet-enter` as well as a `keydown` of `Enter`. |
| `minimize(on)` + `minimized()` | `HUD.windows` round button | Use these when a widget collapses its own way. Notifications collapses to its bell, so it gets no second button. |
| `showKey` | `show_<name>` | The setting that `Hide widget` turns off. |

You can call `register` again: each call merges over the earlier ones. A window with no registration still gets a widget, and its title comes from its bar. `BUILTIN` in `widgets.js` names the shipped widgets, `decide` included.

## Settings entries

- **A string** is a key in the `SCHEMA` of `settings.js`. Use a string for a setting that is also a Wallpaper Engine property. The entry stays in `SCHEMA`, so `tools/check-props.mjs` still checks it against `project.json`. The global panel does not show that row. The row is in the widget's sheet.
- **A string whose `SCHEMA` entry has `alsoInPanel: true`** shows in the widget's sheet and stays in the global panel too. The wallpaper widget uses it for `background_folder` and `background_shuffle_minutes`.
- **An object** is a HUD-only setting, with the same shape as a `SCHEMA` entry (`{ key, text, type, value, ... }`). The registry defines its default. A Wallpaper Engine property never uses an object entry.

Both kinds save through `HUD.settings` (the companion store), in the same way as the global panel.

The companion reads 1 sheet setting itself: `decide_refresh_minutes` (Waiting on you) sets how often it polls airhub, 1 to 60 minutes. It applies a change at once (`pollMinutesFrom` in `companion/src/decide.js`).

## Other calls

| Call | What it does |
|---|---|
| `HUD.widgets.get(name)` | Returns the widget's definition. |
| `HUD.widgets.list()` | Returns the definitions of all widgets. |
| `HUD.widgets.owner(key)` | Returns the name of the widget whose sheet has that setting. |
| `HUD.widgets.fieldsOf(name)` | Returns the widget's settings entries. |
| `HUD.widgets.statusOf(name)` | Returns the widget's status. |
| `HUD.widgets.ago(at)` | Returns `just now`, `14m ago`, `3h ago` or `2d ago` for an epoch-ms time, for status lines. |
| `HUD.widgets.minimize(name, on?)` / `isMinimized(name)` | Minimizes or restores the widget, or tells its state. |
| `HUD.widgets.hide(name)` | Turns off `showKey` and shows a toast with Undo. |
| `HUD.widgets.openMenu(name, x, y)` / `closeMenu()` | Opens or closes the menu. |
| `HUD.widgets.openSheet(name)` / `closeSheet()` | Opens or closes the sheet. |
| `await HUD.widgets.readConfig(section)` / `writeConfig(section, values)` | Reads or writes a `config.json` section. See [Companion: per-widget config](#companion-per-widget-config). |

## Keyboard

- **Open the menu:** `Shift+F10` or the context-menu key opens the menu for the widget that has the keyboard. If no widget has the keyboard, the menu opens for the widget you clicked last.
- **Use the menu:** `↑` and `↓` move. `Home` and `End` go to the first or the last item. `Enter` runs the item. `Esc` closes the menu and gives the keyboard back.
- **Close the sheet:** `Esc`.
- **Both key paths work.** In a browser, the keys come as normal key events. In Wallpaper Engine, the helper relays the keys, and `HUD.input.intercept` handles them.
- **Skip minimized widgets:** `Ctrl+`` does not go to a minimized widget.

## Toasts

```js
HUD.toast('Calendar hidden', { undo: () => HUD.settings.reset('show_calendar') });
HUD.toast('Could not save', { kind: 'error', reason: 'companion offline' });
```

- **Area:** all toasts show in 1 area, `#toasts`, at the bottom centre of the screen. At most 3 show at the same time. When a 4th comes, the oldest goes.
- **Time on screen:** 5 s for info, 8 s for a toast with Undo, 9 s for an error. `ms` sets a different time. If you point at a toast or tab into it, it stays.
- **Error toasts:** `kind: 'error'` makes the toast an alert. `reason` adds a second line with the cause.
- **Keyboard:** the Undo and close buttons are real buttons. In Wallpaper Engine, click a toast first to give it the keyboard. Then `Enter` runs Undo and `Esc` closes the toast.
- **Reduced motion:** a toast appears with no animation.
- **Deferred delete:** `done` runs 1 time when the toast goes without Undo (time out, close button, or pushed out by a 4th toast). Use it to delete only after Undo is no longer offered: `HUD.toast('Work removed', { undo, done: () => saveWithout('work') })`.
- **Return value:** `HUD.toast` returns `{ close }`. `HUD.toast.clear()` removes all toasts.

## Companion: per-widget config

Some values live in `companion/config.json`, not in the store, for example calendar ICS URLs and the GitHub token. For these values:

```
GET /widget-config/<section>?token=<companion token>
PUT /widget-config/<section>?token=<companion token>   (content-type: application/json, body = fields to change)
```

Both calls return `{ section, values }`.

- **Secrets are write-only.** In a response, a secret field is always `{ set: true | false }`. The companion never sends or logs the value.
- **A PUT keeps a secret that you do not send.** If the PUT leaves the secret field out, or sends back the masked `{ set }` object, the stored value stays. An empty string or an empty list clears the secret.
- **Each write is atomic.** The companion writes a temp file and then renames it over `config.json`. Read and write happen in one synchronous step.
- **Only listed sections and fields are reachable.** `SECTIONS` in `widget-config.js` lists them. Today it lists `calendar` (`sources`, `icsUrls` secret, `refreshMinutes`) and `github` (`token` secret, `repos`, `labels`, `repoHints`). The companion token is never reachable.
- **A `custom` field brings its own rules.** `mask` makes the value a page sees, `check` validates a new value against the stored one, `derive` gives the value while `config.json` has none, and `also` names fields to write with it.

### Calendar sources

`calendar.sources` is the list that the calendar sheet edits: `[{ id, name, color, enabled, url }]`. Code: `companion/src/calendar-sources.js`.

- **The address is a secret.** A GET shows each `url` as `{ set: true | false }`. In a PUT, a `url` of `{ set: true }`, or no `url`, keeps the stored address of the source with that `id`. A new address is a string (`http`, `https` or `webcal`). A source that the PUT leaves out is removed. A new source has no `id`; the companion gives it one.
- **Migration.** Before the first save, `sources` reads as the old `icsUrls` list (ids `cal-1`, `cal-2`, ...). The first save of `sources` stores them and empties `icsUrls`.
- **Test.** The sheet sends `{ t: 'cal.test', id }` for a saved source, or `{ t: 'cal.test', url }` for a typed address. The reply `cal.tested` is `{ ok: true, count }` or `{ ok: false, error }`. The error is plain language and never contains the address.
- **Status.** The state message has `calendarStatus` (`{ total, enabled, lastSync, syncing, errors: [{ id, name, error }] }`). The companion sends `{ t: 'calendar.status', status }` after each sync and each config change.
- **Errors are JSON.** An error response is `{ error }` with status 400, 403, 404, 405, 413, 415 or 500. The error text names fields, never values.

`GET /fonts/list?token=<companion token>` returns `{ families }`: the font family names installed in `C:/Windows/Fonts` and the per-user fonts folder, read from each font file's name table. The clock's font picker uses it. The companion caches the list for 10 minutes.

To add a section, add an entry to `SECTIONS`. Mark a field `secret: true` if a stranger could use its value. The companion applies `calendar` and `github` changes immediately. After a `github` change, it sends `{ t: 'gh.configured', on }` to every wallpaper. It applies other sections at the next restart.

## Todo widget sheet

`wallpaper/js/todo-settings.js` fills the sheet of the todo widget (Todo, Notes and Issues):

- **Status line:** `GitHub ok as <login>, N repos`, or the problem in plain words.
- **Connections:** token set or not, the login and scopes that GitHub reports, the rate limit left, the repos, and the local filer model (running, idle or off) with its model file name.
- **Test connection:** sends `{ t: 'gh.check' }`. The companion calls `GET https://api.github.com/user` with the stored token (`GitHub.check()` in `companion/src/github.js`) and answers `{ github, llm }`. The answer never contains the token.
- **Replace token:** a password box. The sheet writes the token with `writeConfig('github', { token })`, empties the box, then tests the new token.
- **Repos and default labels:** add and remove. Each change shows a toast with Undo.

## Todo list keys

When the add box has the keyboard, `↓` selects the first task. While a task is selected: `↑` `↓` `Home` `End` move, `Space` checks, `F2` or `Enter` edits in place (`Enter` saves, `Esc` cancels), `Del` deletes, `+` adds a subtask, `Esc` goes back to the add box. A click on a task selects it, and a double-click edits it. Deleting a task or a note, and Clear done, show a toast with Undo.
