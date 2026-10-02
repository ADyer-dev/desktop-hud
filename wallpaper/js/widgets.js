/*
 * Widget foundation (issue #11): one registry every window joins, and what it gives each of them.
 *
 *   - a minimize control (in the window bar, or on hover for a window without one) that turns the
 *     window into a round icon button like the notifications bell; a click restores it, a drag
 *     moves it, and the state is saved with the layout (windows.js, layout._min)
 *   - a right-click menu: Settings..., Minimize / Restore, Reset position, Hide widget. Shift+F10
 *     or the context-menu key opens it for the widget that has the keyboard, on both key paths
 *     (browser keys and keys the helper relays in wallpaper engine). It never reaches HudHost's
 *     windows desktop menu (desktop-host.js treats .hud-layer and .win as part of the HUD)
 *   - a settings sheet: a status line first, then the widget's own settings (saved through
 *     HUD.settings like the global panel), then whatever the widget renders itself
 *
 * Register from the widget's own file, at load (before main.js runs):
 *
 *   HUD.widgets.register('clock', { title, icon, settings: ['clock_24h'], status() {...} });
 *
 * Every window is a widget even without that call: BUILTIN names the shipped ones, and any other
 * .win[data-win] gets a title from its bar. The settings cog (#w-settings) is not a widget.
 * docs/widgets.md is the full api.
 */
HUD.widgets = (function () {
  const { $, $$, h } = HUD;
  const NOT_WIDGETS = new Set(['settings']); // the cog opens the global panel; it is not a widget

  // icon glyphs: svg path data on a 24 px grid, stroked like the notifications bell (.hud-icon svg)
  const ICONS = {
    generic: 'M5 5h14v14H5z M5 9h14',
    clock: 'M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18z M12 7.5V12l3 2',
    terminal: 'M3.5 5h17v14h-17z M7.5 9.5l3 2.5-3 2.5 M12.5 15h4',
    calendar: 'M4 6h16v14H4z M4 10h16 M8 3.5v4 M16 3.5v4',
    notifications: 'M6 16.5V11a6 6 0 0 1 12 0v5.5l1.5 1.5h-15z M10 20.5a2 2 0 0 0 4 0',
    todo: 'M10 6.5h10 M10 12h10 M10 17.5h10 M4 6.5l1.3 1.3L7.8 5.3 M4 12l1.3 1.3 2.5-2.5 M4 17.5l1.3 1.3 2.5-2.5',
    media: 'M9 17.5V5.5l11-2v12 M9 17.5a2.5 2.5 0 1 1-5 0a2.5 2.5 0 1 1 5 0z M20 15.5a2.5 2.5 0 1 1-5 0a2.5 2.5 0 1 1 5 0z',
    pulse: 'M3 12h4l2.5-6 5 12 2.5-6h4',
    decide: 'M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18z M9.6 9.4a2.5 2.5 0 1 1 3.4 2.4c-.6.3-1 .8-1 1.5v.6 M12 16.8v.2',
  };
  // the shipped widgets; a widget's own file adds settings, a status or a minimize of its own
  const BUILTIN = {
    clock: { title: 'Clock' },
    terminal: { title: 'Terminal' },
    calendar: { title: 'Calendar' },
    notifications: { title: 'Notifications' },
    todo: { title: 'Todo & notes' },
    media: { title: 'Now playing' },
    pulse: { title: 'Pulse' },
    decide: { title: 'Waiting on you' },
  };
  const STATES = new Set(['ok', 'warn', 'off']);

  /**
   * @typedef {{state: 'ok'|'warn'|'off', text: string}} WidgetStatus
   * @typedef {{name: string, title: string, icon: string, showKey: string, settings: Array<object>,
   *   render: ((el: HTMLElement) => void)|null, status: (() => WidgetStatus)|null,
   *   minimize: ((on: boolean) => void)|null, minimized: (() => boolean)|null}} WidgetDef
   */
  /** @type {Record<string, WidgetDef>} */
  const defs = {};

  // ---------------------------------------------------------------- registry

  /**
   * Turns one `settings` entry into a schema entry: a key names a SCHEMA property (a Wallpaper
   * Engine property, kept in settings.js for project.json parity); an object is a hud-only
   * setting, whose default is defined here.
   *
   * @param {string|{key: string, text: string, type: string, value: unknown}} entry - the entry
   * @param {string} name - the widget (for the error message)
   * @returns {object|null} the schema entry, null for one that cannot be used (logged)
   */
  function resolveField(entry, name) {
    if (typeof entry === 'string') {
      const f = HUD.settingsPanel.SCHEMA.find((s) => s.key === entry);
      if (!f) console.error(`widgets: ${name} lists setting "${entry}", which settings.js SCHEMA does not have`);
      return f || null;
    }
    if (!entry || typeof entry !== 'object' || typeof entry.key !== 'string' || typeof entry.type !== 'string' || typeof entry.text !== 'string') {
      console.error(`widgets: ${name} has a setting without key, type and text`);
      return null;
    }
    if (!(entry.key in HUD.settings.defaults)) HUD.settings.defineDefaults({ [entry.key]: entry.value });
    return entry;
  }

  /**
   * Registers a widget, or adds to one: later calls merge over earlier ones and over BUILTIN.
   *
   * @param {string} name - the window's data-win (its element is #w-<name>)
   * @param {{title?: string, icon?: string, settings?: Array<string|object>, render?: (el: HTMLElement) => ((() => void)|void),
   *   status?: () => WidgetStatus, minimize?: (on: boolean) => void, minimized?: () => boolean, showKey?: string}} def -
   *   title: shown in the menu and the sheet; icon: svg path data (24 px grid, stroked) for the
   *   minimized button; settings: SCHEMA keys and/or hud-only schema entries for the sheet;
   *   render: fills the sheet's own area each time it opens, and may return a cleanup that runs
   *   when the sheet closes (save a typed name, drop listeners); status: the sheet's status line;
   *   minimize + minimized: a widget that collapses its own way (notifications); showKey: the
   *   setting that shows or hides it (default show_<name>)
   * @returns {WidgetDef} the merged definition
   * @throws {Error} when name is not a non-empty string or is the settings cog
   * @example
   * HUD.widgets.register('clock', { title: 'Clock', settings: ['clock_24h', 'clock_seconds'], status: () => ({ state: 'ok', text: 'Local time' }) });
   */
  function register(name, def = {}) {
    if (typeof name !== 'string' || !name || NOT_WIDGETS.has(name)) throw new Error(`widgets: "${name}" cannot be registered as a widget`);
    const prev = defs[name] || base(name, BUILTIN[name] && BUILTIN[name].title);
    const next = { ...prev };
    if (typeof def.title === 'string' && def.title) next.title = def.title;
    if (typeof def.icon === 'string' && def.icon) next.icon = def.icon;
    if (typeof def.showKey === 'string' && def.showKey) next.showKey = def.showKey;
    if (Array.isArray(def.settings)) next.settings = def.settings.map((s) => resolveField(s, name)).filter(Boolean);
    for (const k of ['render', 'status', 'minimize', 'minimized']) if (typeof def[k] === 'function') next[k] = def[k];
    defs[name] = next;
    return next;
  }

  /**
   * Builds the plain definition every widget starts from.
   *
   * @param {string} name - the window's data-win
   * @param {string} [title] - its title; the name when missing
   * @returns {WidgetDef} the definition
   */
  function base(name, title) {
    return { name, title: title || name, icon: ICONS[name] || ICONS.generic, showKey: `show_${name}`, settings: [], render: null, status: null, minimize: null, minimized: null };
  }

  /**
   * Finds a widget's window.
   *
   * @param {string} name - the window's data-win
   * @returns {HTMLElement|null} the .win element
   */
  const winOf = (name) => $(`.win[data-win="${CSS.escape(name)}"]`);

  /**
   * Returns a widget's definition: registered, built in, or made up for a window nobody registered.
   *
   * @param {string} name - the window's data-win
   * @returns {WidgetDef|null} null for the settings cog and for a name with neither a window nor a registration
   * @example
   * HUD.widgets.get('pulse').title; // 'Pulse'
   */
  function get(name) {
    if (typeof name !== 'string' || NOT_WIDGETS.has(name)) return null;
    if (defs[name]) return defs[name];
    if (BUILTIN[name]) return register(name);
    const win = winOf(name);
    if (!win) return null;
    const title = win.querySelector('.win-title');
    return base(name, (title && title.textContent.trim()) || name);
  }

  /**
   * Lists every widget: the registered and built-in ones, and any other window on the page.
   *
   * @returns {WidgetDef[]} definitions in page order, then the ones without a window
   */
  function list() {
    const names = [...$$('.win[data-win]').map((w) => w.dataset.win), ...Object.keys(BUILTIN), ...Object.keys(defs)];
    return [...new Set(names)].map(get).filter(Boolean);
  }

  /**
   * Names the widget whose sheet holds a setting.
   *
   * @param {string} key - a property key
   * @returns {string|null} the widget name, null when the setting stays in the global panel
   */
  function owner(key) {
    const d = Object.values(defs).find((x) => x.settings.some((s) => s.key === key));
    return d ? d.name : null;
  }

  /**
   * Returns a widget's settings as schema entries.
   *
   * @param {string} name - the widget
   * @returns {object[]} its settings; empty for an unknown widget
   */
  const fieldsOf = (name) => (get(name) || { settings: [] }).settings;

  /**
   * Reads a widget's status for the sheet; the companion connection when it has no status of its own.
   *
   * @param {string} name - the widget
   * @returns {WidgetStatus} the status; a broken status() reads as warn
   */
  function statusOf(name) {
    const d = get(name);
    if (!d || !d.status) return HUD.isConnected() ? { state: 'ok', text: 'Connected to the companion' } : { state: 'off', text: 'Companion offline: start it with start-companion.vbs' };
    try {
      const s = d.status();
      return { state: s && STATES.has(s.state) ? s.state : 'warn', text: s && typeof s.text === 'string' ? s.text : '' };
    } catch (e) {
      console.error(e);
      return { state: 'warn', text: 'Status unavailable' };
    }
  }

  /**
   * Says how long ago something happened, for status lines and stale-data notes.
   *
   * @param {unknown} at - when, epoch ms
   * @param {number} [now] - the current time, epoch ms
   * @returns {string} "just now", "14m ago", "3h ago" or "2d ago"; '' when at is not a finite number
   * @example
   * HUD.widgets.ago(Date.now() - 14 * 60000); // '14m ago'
   */
  function ago(at, now = Date.now()) {
    if (typeof at !== 'number' || !Number.isFinite(at)) return '';
    const m = Math.floor(Math.max(0, now - at) / 60000);
    if (m < 1) return 'just now';
    if (m < 60) return `${m}m ago`;
    if (m < 1440) return `${Math.floor(m / 60)}h ago`;
    return `${Math.floor(m / 1440)}d ago`;
  }

  // ---------------------------------------------------------------- actions

  /**
   * Tells whether a widget is minimized (its own way, or as a round button).
   *
   * @param {string} name - the widget
   * @returns {boolean} true when minimized
   */
  function isMinimized(name) {
    const d = get(name);
    return d && d.minimized ? !!d.minimized() : HUD.windows.isMinimized(name);
  }

  /**
   * Minimizes a widget to its button, or restores it.
   *
   * @param {string} name - the widget
   * @param {boolean} [on] - true minimizes, false restores; toggles when left out
   * @returns {void}
   * @example
   * HUD.widgets.minimize('pulse', true);
   */
  function minimize(name, on = !isMinimized(name)) {
    const d = get(name);
    if (!d) return;
    const active = HUD.input.active();
    if (on && active && active.el.closest && active.el.closest('.win') === winOf(name)) HUD.input.blur();
    if (d.minimize) d.minimize(!!on); else HUD.windows.setMinimized(name, !!on);
  }

  /**
   * Hides a widget through its show setting and offers Undo in a toast.
   *
   * @param {string} name - the widget
   * @returns {void}
   */
  function hide(name) {
    const d = get(name);
    if (!d) return;
    if (!(d.showKey in HUD.settings.defaults)) {
      HUD.toast(`${d.title} cannot be hidden`, { kind: 'error', reason: `there is no ${d.showKey} setting for it` });
      return;
    }
    const o = HUD.settings.get();
    const had = d.showKey in o, prev = o[d.showKey];
    HUD.settings.set(d.showKey, false);
    HUD.toast(`${d.title} hidden. Settings → Widgets turns it back on.`, {
      undo: /** @returns {void} puts the show setting back as it was */ () => { if (had) HUD.settings.set(d.showKey, prev); else HUD.settings.reset(d.showKey); },
    });
  }

  // ---------------------------------------------------------------- per-widget config (companion)

  /**
   * Reads a widget's config.json section from the companion; secret fields come back as { set }.
   *
   * @param {string} section - e.g. 'calendar' (companion/src/widget-config.js SECTIONS)
   * @returns {Promise<Record<string, unknown>>} field -> value
   * @throws {Error} with the companion's own reason when it refuses, or when it is offline
   * @example
   * const cal = await HUD.widgets.readConfig('calendar'); // { icsUrls: { set: true }, refreshMinutes: 10 }
   */
  async function readConfig(section) {
    return configCall(section, { method: 'GET' });
  }

  /**
   * Writes fields of a widget's config.json section; a secret left out keeps its stored value.
   *
   * @param {string} section - e.g. 'github'
   * @param {Record<string, unknown>} values - only the fields to change
   * @returns {Promise<Record<string, unknown>>} the section afterwards, secrets masked
   * @throws {Error} with the companion's own reason when it refuses, or when it is offline
   * @example
   * await HUD.widgets.writeConfig('github', { token: typed });
   */
  async function writeConfig(section, values) {
    return configCall(section, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(values) });
  }

  /**
   * Calls the companion's /widget-config route.
   *
   * @param {string} section - the section
   * @param {RequestInit} init - fetch options
   * @returns {Promise<Record<string, unknown>>} the masked values
   * @throws {Error} the companion's error text, or 'companion offline'
   */
  async function configCall(section, init) {
    let r;
    try { r = await fetch(HUD.companionUrl(`/widget-config/${encodeURIComponent(section)}`), { ...init, cache: 'no-store' }); } catch {
      throw new Error('companion offline: start it with start-companion.vbs');
    }
    const body = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(typeof body.error === 'string' ? body.error : `the companion answered ${r.status}`);
    return body.values || {};
  }

  // ---------------------------------------------------------------- decoration

  /**
   * Builds an svg glyph for an icon.
   *
   * @param {string} d - svg path data
   * @returns {SVGSVGElement} the glyph
   */
  function glyph(d) {
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    const p = document.createElementNS(NS, 'path');
    p.setAttribute('d', d);
    svg.append(p);
    return svg;
  }

  /**
   * Gives one window its minimize controls and its minimized button.
   *
   * @param {HTMLElement} win - a .win[data-win]
   * @returns {void}
   */
  function decorate(win) {
    const name = win.dataset.win;
    const d = get(name);
    if (!d || d.minimize || win.querySelector(':scope > .win-min-icon')) return; // own minimize: nothing to add
    /**
     * Restores the window from its round button.
     *
     * @returns {void}
     */
    const onRestore = () => minimize(name, false);
    /**
     * Minimizes the window to its round button.
     *
     * @returns {void}
     */
    const onMinimize = () => minimize(name, true);
    win.prepend(h('button', { class: 'hud-icon win-min-icon drag-handle', type: 'button', title: `${d.title}: click to restore, drag to move`, 'aria-label': `Restore ${d.title}`, onclick: onRestore }, glyph(d.icon)));
    const bar = win.querySelector(':scope > .win-bar');
    if (bar) bar.append(h('button', { class: 'bar-btn icon win-min', type: 'button', title: 'Minimize to a button', 'aria-label': `Minimize ${d.title}`, onclick: onMinimize }, '−'));
    // for a window without a bar, or whose bar its style hides (media overlay): shows on hover
    win.append(h('button', { class: 'win-min-float', type: 'button', title: 'Minimize to a button', 'aria-label': `Minimize ${d.title}`, onclick: onMinimize }, '−'));
  }

  // ---------------------------------------------------------------- context menu
  let menu, menuTarget, menuFor = null, menuPrev = null, menuPrevEl = null, sel = -1;

  /**
   * Returns the menu's items.
   *
   * @returns {HTMLButtonElement[]} the enabled and disabled items, in order
   */
  const items = () => [...menu.querySelectorAll('[role=menuitem]')];

  /**
   * Marks one menu item as selected and gives it the browser focus.
   *
   * @param {number} i - item index; wraps around
   * @returns {void}
   */
  function select(i) {
    const all = items();
    if (!all.length) return;
    sel = (i + all.length) % all.length;
    all.forEach((b, j) => b.classList.toggle('sel', j === sel));
    all[sel].focus({ preventScroll: true });
  }

  /**
   * Runs a menu action for the widget the menu is open for.
   *
   * @param {string} action - settings | minimize | reset | hide
   * @returns {void}
   */
  function act(action) {
    const name = menuFor;
    if (!name) return;
    closeMenu(action === 'reset');
    if (action === 'settings') openSheet(name);
    else if (action === 'minimize') minimize(name);
    else if (action === 'reset') HUD.windows.resetOne(name);
    else if (action === 'hide') hide(name);
  }

  /**
   * Opens the widget menu.
   *
   * @param {string} name - the widget
   * @param {number} x - left edge in css px (kept on screen)
   * @param {number} y - top edge in css px (kept on screen)
   * @param {boolean} [byKeyboard] - true selects the first item, so arrows and Enter work at once
   * @returns {void}
   * @example
   * HUD.widgets.openMenu('pulse', 400, 300);
   */
  function openMenu(name, x, y, byKeyboard = false) {
    const d = get(name);
    if (!d) return;
    closeMenu(false);
    closeSheet();
    menuFor = name;
    menuPrev = HUD.input.active();
    menuPrevEl = byKeyboard ? document.activeElement : null;
    const hasShow = d.showKey in HUD.settings.defaults;
    menu.dataset.widget = name;
    menu.setAttribute('aria-label', `${d.title} menu`);
    /**
     * Builds one menu item.
     *
     * @param {string} action - the data-action
     * @param {string} label - the visible text
     * @param {boolean} [disabled] - greyed out
     * @returns {HTMLButtonElement} the item
     */
    const item = (action, label, disabled = false) => h('button', { class: 'hud-menu-item', type: 'button', role: 'menuitem', 'data-action': action, disabled, tabindex: '-1', onclick: /** @returns {void} */ () => act(action) }, label);
    menu.replaceChildren(
      h('div', { class: 'hud-menu-title' }, glyph(d.icon), h('span', null, d.title)),
      item('settings', 'Settings…'),
      item('minimize', isMinimized(name) ? 'Restore' : 'Minimize'),
      item('reset', 'Reset position'),
      h('div', { class: 'hud-menu-sep', role: 'separator' }),
      item('hide', 'Hide widget', !hasShow));
    menu.classList.remove('hidden');
    const r = menu.getBoundingClientRect();
    menu.style.left = `${Math.max(8, Math.min(x, innerWidth - r.width - 8))}px`;
    menu.style.top = `${Math.max(8, Math.min(y, innerHeight - r.height - 8))}px`;
    HUD.input.focus(menuTarget);
    sel = -1;
    if (byKeyboard) select(0); else menu.focus({ preventScroll: true });
  }

  /**
   * Closes the widget menu.
   *
   * @param {boolean} [restore] - true gives the keyboard back to the widget that had it
   * @returns {void}
   */
  function closeMenu(restore = true) {
    if (!menu || menu.classList.contains('hidden')) return;
    menu.classList.add('hidden');
    menuFor = null;
    if (HUD.input.active() === menuTarget) HUD.input.focus(restore ? menuPrev : null);
    if (restore && menuPrevEl && menuPrevEl.isConnected && typeof menuPrevEl.focus === 'function') menuPrevEl.focus({ preventScroll: true });
    menuPrev = menuPrevEl = null;
  }

  /**
   * Moves or acts on the menu for one key (both key paths end here).
   *
   * @param {number} vk - windows virtual key code
   * @param {boolean} shift - shift held
   * @returns {boolean} true when the key was the menu's
   */
  function menuKey(vk, shift) {
    const all = items();
    switch (vk) {
      case 27: closeMenu(true); return true;
      case 40: select(sel + 1); return true;
      case 38: select(sel < 0 ? all.length - 1 : sel - 1); return true;
      case 36: select(0); return true;
      case 35: select(all.length - 1); return true;
      case 9: select(sel + (shift ? -1 : 1)); return true;
      case 13: case 32: if (sel >= 0 && !all[sel].disabled) act(all[sel].dataset.action); return true;
      default: return false;
    }
  }

  let lastPressed = null; // the widget window pressed last, for Shift+F10 after a click on a plain area

  /**
   * Finds the widget that has the keyboard: browser focus first, then the relayed-key target,
   * then the widget clicked last (a click on a widget's bar gives it no focus of its own).
   *
   * @returns {string|null} its name
   */
  function keyboardWidget() {
    const from = [document.activeElement, HUD.input.active() && HUD.input.active().el, lastPressed && lastPressed.isConnected && lastPressed.offsetParent ? lastPressed : null];
    for (const el of from) {
      const win = el && el.closest ? el.closest('.win[data-win]') : null;
      if (win && get(win.dataset.win)) return win.dataset.win;
    }
    return null;
  }

  /**
   * Opens the menu for the widget with the keyboard, at its top-left corner.
   *
   * @returns {boolean} true when a widget had the keyboard
   */
  function openMenuByKeyboard() {
    const name = keyboardWidget();
    if (!name) return false;
    const r = winOf(name).getBoundingClientRect();
    openMenu(name, r.left + 16, r.top + 16, true);
    return true;
  }

  // ---------------------------------------------------------------- settings sheet
  let sheet, sheetTarget, sheetFor = null, sheetRows = null, sheetEditing = null, statusTimer = null;
  /** @type {(() => void)|null} what the open sheet's render returned: runs once when the sheet closes */
  let sheetCleanup = null;

  /**
   * Shows the open sheet's status line.
   *
   * @returns {void}
   */
  function renderStatus() {
    if (!sheetFor) return;
    const s = statusOf(sheetFor);
    const line = sheet.querySelector('.sheet-status');
    line.dataset.state = s.state;
    line.querySelector('.sheet-status-text').textContent = s.text;
  }

  /**
   * Opens a widget's settings sheet: status line, its settings, then its own content.
   *
   * @param {string} name - the widget
   * @returns {void}
   * @example
   * HUD.widgets.openSheet('clock');
   */
  function openSheet(name) {
    const d = get(name);
    if (!d) return;
    closeMenu(false);
    closeSheet();
    HUD.settingsPanel.close();
    sheetFor = name;
    sheet.dataset.widget = name;
    sheetRows = d.settings.length ? HUD.settingsPanel.renderFields(d.settings, { onEdit: /** @param {HTMLInputElement} t - the text box relayed keys now edit @returns {void} */ (t) => { sheetEditing = t; } }) : null;
    const custom = h('div', { class: 'sheet-custom' });
    // a text box the widget draws itself takes relayed keys too (wallpaper engine), like the rows above
    custom.addEventListener('focusin', /** @param {FocusEvent} e - the focus @returns {void} */ (e) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) sheetEditing = e.target;
    });
    const body = h('div', { class: 'win-body settings-body sheet-body' },
      h('div', { class: 'sheet-status', role: 'status' }, h('span', { class: 'sheet-dot', 'aria-hidden': 'true' }), h('span', { class: 'sheet-status-text' })),
      ...(sheetRows ? sheetRows.nodes : d.render ? [] : [h('p', { class: 'settings-note' }, `${d.title} has no settings of its own yet.`)]),
      custom);
    const win = sheet.querySelector('.sheet-win');
    win.querySelector('.sheet-icon').replaceChildren(glyph(d.icon));
    win.querySelector('.win-title').textContent = d.title;
    win.querySelector('.sheet-body')?.remove();
    win.append(body);
    // a text box the widget draws itself takes relayed keys (wallpaper engine) like the settings rows'
    custom.addEventListener('focusin', /** @param {FocusEvent} e - the focus @returns {void} */ (e) => {
      const t = e.target;
      if (t instanceof HTMLTextAreaElement || (t instanceof HTMLInputElement && /^(text|password|url|search)$/.test(t.type))) sheetEditing = t;
    });
    if (d.render) {
      try {
        const cleanup = d.render(custom);
        sheetCleanup = typeof cleanup === 'function' ? cleanup : null;
      } catch (e) { console.error(e); custom.replaceChildren(h('p', { class: 'settings-status error' }, 'This widget could not draw its settings; see the console.')); }
    }
    renderStatus();
    statusTimer = setInterval(renderStatus, 1000);
    sheet.classList.remove('hidden');
    HUD.input.focus(sheetTarget);
  }

  /**
   * Closes the settings sheet, saving a typed path box first.
   *
   * @returns {void}
   */
  function closeSheet() {
    if (!sheet || sheet.classList.contains('hidden')) return;
    if (sheetRows) sheetRows.commit();
    if (sheetCleanup) { const c = sheetCleanup; sheetCleanup = null; try { c(); } catch (e) { console.error(e); } }
    clearInterval(statusTimer);
    statusTimer = null;
    sheet.classList.add('hidden');
    sheetFor = null;
    sheetRows = null;
    sheetEditing = null;
    if (HUD.input.active() === sheetTarget) HUD.input.blur();
  }

  // ---------------------------------------------------------------- start

  /**
   * Builds the menu and the sheet, decorates every window and wires mouse and keys.
   *
   * @returns {void}
   * @example
   * HUD.widgets.start(); // main.js, after HUD.windows.start()
   */
  function start() {
    menu = h('div', { id: 'widget-menu', class: 'hud-menu hud-layer hidden', role: 'menu', tabindex: '-1' });
    menu.addEventListener('contextmenu', /** @param {MouseEvent} e - the event @returns {void} */ (e) => e.preventDefault());
    menuTarget = HUD.input.register({ el: menu, onKey: /** @param {{vk: number, shift: boolean}} k - a relayed key @returns {void} */ (k) => { menuKey(k.vk, k.shift); } });

    const closeBtn = h('button', { class: 'bar-btn icon', type: 'button', title: 'Close (Esc)', 'aria-label': 'Close', onclick: closeSheet }, '✕');
    /**
     * Closes the sheet on a press on its backdrop (outside the sheet window).
     *
     * @param {MouseEvent} e - the press
     * @returns {void}
     */
    const onBackdrop = (e) => { if (e.target === sheet) closeSheet(); };
    sheet = h('div', { id: 'widget-sheet', class: 'settings widget-sheet hud-layer hidden', onmousedown: onBackdrop },
      h('section', { class: 'win settings-win sheet-win no-drag', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'sheet-title', 'data-minw': '0' },
        h('header', { class: 'win-bar' }, h('span', { class: 'hud-icon sheet-icon' }), h('span', { class: 'win-title', id: 'sheet-title' }), h('span', { class: 'spacer' }), closeBtn)));
    sheetTarget = HUD.input.register({
      el: sheet,
      onBlur: /** @returns {void} saves a typed path box when the keyboard leaves */ () => { if (sheetRows) sheetRows.commit(); sheetEditing = null; },
      onKey: /** @param {{vk: number}} k - a relayed key @returns {void} */ (k) => {
        if (k.vk === 27) { closeSheet(); return; }
        // a relayed Enter reaches the box as a 'sheet-enter' event, so a widget's own box can act on it
        const el = sheetEditing;
        if (el) HUD.input.editText(el, k, { onEscape: closeSheet, onEnter: /** @returns {void} */ () => el.dispatchEvent(new CustomEvent('sheet-enter', { bubbles: true })) });
      },
    });
    document.body.append(menu, sheet);

    for (const win of $$('.win[data-win]')) decorate(win);

    // a right press on a widget changes nothing (no focus, no raise), so the menu's Esc gives the
    // keyboard back to whatever had it. window capture runs before input.js and windows.js
    window.addEventListener('mousedown', /** @param {MouseEvent} e - the press @returns {void} */ (e) => {
      const t = e.target instanceof Element ? e.target : null;
      if (menuFor && !(t && menu.contains(t))) closeMenu(false);
      const win = t && t.closest('.win[data-win]');
      lastPressed = win && get(win.dataset.win) ? win : null;
      if (e.button === 2 && win && get(win.dataset.win)) e.stopPropagation();
    }, true);
    document.addEventListener('contextmenu', /** @param {MouseEvent} e - the event @returns {void} */ (e) => {
      const t = e.target instanceof Element ? e.target : null;
      const win = t && t.closest('.win[data-win]');
      if (!win || !get(win.dataset.win)) return;
      e.preventDefault();
      openMenu(win.dataset.win, e.clientX, e.clientY, false);
    }, true);
    document.addEventListener('keydown', /** @param {KeyboardEvent} e - the key @returns {void} */ (e) => {
      let done = false;
      if (menuFor) done = menuKey(e.keyCode, e.shiftKey);
      else if (sheetFor && e.key === 'Escape') { closeSheet(); done = true; }
      else if (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) done = openMenuByKeyboard();
      if (done) { e.preventDefault(); e.stopPropagation(); }
    }, true);
    // relayed keys (wallpaper engine): Shift+F10 or the context-menu key on the widget with the keyboard
    HUD.input.intercept(/** @param {{vk: number, shift: boolean}} k - a relayed key @returns {boolean} true when it opened the menu */
      (k) => !menuFor && (k.vk === 93 || (k.vk === 121 && k.shift)) && openMenuByKeyboard());
    HUD.onProps(/** @returns {void} keeps an open sheet's rows current */ () => { if (sheetRows) sheetRows.refresh(); });
    addEventListener('blur', /** @returns {void} the page lost focus: no menu left hanging */ () => closeMenu(false));
  }

  return { register, get, list, owner, fieldsOf, statusOf, ago, isMinimized, minimize, hide, openMenu, closeMenu, openSheet, closeSheet, readConfig, writeConfig, ICONS, start };
})();
