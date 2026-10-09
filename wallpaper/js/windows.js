/*
 * Free-floating widget windows: drag by the title bar (or anywhere on
 * frameless widgets), resize from the bottom-right corner, snap to an 8px grid.
 * Layout is stored as fractions of the screen in the companion, so it
 * survives reloads and resolution changes.
 */
HUD.windows = (function () {
  const { $, $$ } = HUD;
  const GRID = 8;
  const MARGIN = 12;
  const GAP = 8; // the space a grown widget keeps from the widget it stops at

  // landscape defaults (wider than tall): the terminal over the calendar on the left with the
  // wallpaper controller beside the calendar, notifications and todo down the right, the clock and
  // now playing in the middle. they never overlap down to 1280x720 css px (1920x1080 at 150 %
  // windows scaling), min sizes included: companion/tools/layout-page.test.mjs checks it.
  const DEFAULTS = {
    clock:         { x: 0.350, y: 0.030, w: 0.300, h: 0.150 },
    terminal:      { x: 0.010, y: 0.020, w: 0.330, h: 0.530 },
    calendar:      { x: 0.010, y: 0.585, w: 0.200, h: 0.395 },
    notifications: { x: 0.770, y: 0.020, w: 0.220, h: 0.390 },
    todo:          { x: 0.770, y: 0.425, w: 0.220, h: 0.290 },
    media:         { x: 0.385, y: 0.800, w: 0.230, h: 0.120 }, // overlay, bottom middle
    wallpaper:     { x: 0.218, y: 0.830, w: 0.157, h: 0.150 }, // right of the calendar, left of now playing
    // settings cog: bottom-right corner, under the right column. its size is fixed in css
    // (.icon-widget, 34px at 100 %), the same as its data-minw/minh
    settings:      { x: 0.975, y: 0.950, w: 0.018, h: 0.032 },
  };
  const MEDIA_DEFAULTS = {
    overlay: DEFAULTS.media,
    panel: { x: 0.385, y: 0.760, w: 0.230, h: 0.200 },
  };
  // portrait defaults (taller than wide): the clock on top, the terminal full width under it,
  // the calendar left of notifications and todo, now playing left of the wallpaper controller at
  // the bottom. checked at 1080x1920, 1440x2560 and 720x1280 css px like the landscape set
  const PORTRAIT_DEFAULTS = {
    clock:         { x: 0.250, y: 0.015, w: 0.500, h: 0.080 },
    terminal:      { x: 0.010, y: 0.110, w: 0.980, h: 0.380 },
    calendar:      { x: 0.010, y: 0.505, w: 0.480, h: 0.250 },
    notifications: { x: 0.510, y: 0.505, w: 0.480, h: 0.120 },
    todo:          { x: 0.510, y: 0.640, w: 0.480, h: 0.140 },
    wallpaper:     { x: 0.510, y: 0.800, w: 0.480, h: 0.080 },
    settings:      { x: 0.955, y: 0.965, w: 0.030, h: 0.020 },
  };
  const PORTRAIT_MEDIA_DEFAULTS = {
    overlay: { x: 0.010, y: 0.800, w: 0.480, h: 0.100 },
    panel: { x: 0.010, y: 0.800, w: 0.480, h: 0.140 },
  };
  // Bump when a widget's design changes enough that its saved rect no longer fits. Each
  // version names the widgets whose saved rects it drops; a widget with no saved rect gets its
  // default, so a new widget needs no bump.
  const LAYOUT_VERSION = 3;
  const RESET_ON_UPGRADE = {
    3: ['media'], // media back to overlay by default
  };

  /**
   * Picks the default rects for a screen: the portrait set when it is taller than wide, else the
   * landscape set, with the media rect for the given media style.
   *
   * @param {{w: number, h: number}} screen - viewport size in css px
   * @param {'overlay'|'panel'} style - the media widget's style
   * @returns {Record<string, {x: number, y: number, w: number, h: number}>} default rects as screen fractions, per id
   * @example
   * defaultsFor({ w: 1080, h: 1920 }, 'overlay').terminal; // { x: 0.01, y: 0.11, w: 0.98, h: 0.38 }
   */
  function defaultsFor(screen, style) {
    const portrait = screen.h > screen.w;
    const media = (portrait ? PORTRAIT_MEDIA_DEFAULTS : MEDIA_DEFAULTS)[style === 'panel' ? 'panel' : 'overlay'];
    return { ...(portrait ? PORTRAIT_DEFAULTS : DEFAULTS), media };
  }

  let layout = {};
  let mediaStyle = 'overlay';
  let stateLoaded = false;
  let zTop = 10;
  let saveTimer = null;
  // id -> px height a widget asked for from its own content (autoHeight). it only overrides what
  // is drawn: the saved rect keeps the user's height, so clearing it restores that size, the same
  // way a collapsed widget keeps its rect
  const autoH = {};

  const wins = () => $$('.win[data-win]');
  const locked = () => document.body.classList.contains('layout-locked');
  const snap = (v) => Math.round(v / GRID) * GRID;

  // ---------------------------------------------------------------- placement (pure)

  /**
   * Clamps a rect to the screen: at least the min size, at most the screen less the margins,
   * and moved back inside the margins. This is all a drag gets.
   *
   * @param {{x: number, y: number, w: number, h: number}} r - wanted rect in px
   * @param {{w: number, h: number}} min - min size in px
   * @param {{w: number, h: number}} screen - viewport size in css px
   * @returns {{x: number, y: number, w: number, h: number}} the clamped rect
   * @example
   * clampRect({ x: -5, y: 900, w: 300, h: 300 }, { w: 260, h: 240 }, { w: 1920, h: 1080 }); // { x: 12, y: 768, w: 300, h: 300 }
   */
  function clampRect(r, min, screen) {
    const w = Math.max(min.w, Math.min(r.w, screen.w - MARGIN * 2));
    const h = Math.max(min.h, Math.min(r.h, screen.h - MARGIN * 2));
    const x = Math.max(MARGIN, Math.min(r.x, screen.w - w - MARGIN));
    const y = Math.max(MARGIN, Math.min(r.y, screen.h - h - MARGIN));
    return { x, y, w, h };
  }

  /**
   * Places one widget whose drawn height may be more than its saved height (its min height or
   * its content asked for more) without covering a neighbour in its column.
   *
   * @param {{x: number, y: number, w: number, h: number}} want - the saved spot in px, h = the height it wants drawn
   * @param {number} savedH - the saved height in px; growth is anything past it
   * @param {{w: number, h: number}} min - min size in px
   * @param {Array<{x: number, y: number, w: number, h: number}>} others - the rects it must not cover
   * @param {{w: number, h: number}} screen - viewport size in css px
   * @returns {{x: number, y: number, w: number, h: number}} the rect to draw
   * @remarks A neighbour counts when it shares part of the widget's width and lies wholly above
   *   the saved top or wholly below the saved bottom; one the saved spot already overlaps is a
   *   deliberate overlap and is ignored. The widget stays at its saved top when it fits, moves up
   *   no further than the neighbour above, and with less room than it wants fills the room
   *   between the two neighbours (its content scrolls). With no room for its min height it falls
   *   back to clampRect, the old behaviour.
   * @example
   * fitRect({ x: 19, y: 778, w: 288, h: 300 }, 275, { w: 260, h: 240 }, [terminalRect], { w: 1920, h: 1080 });
   */
  function fitRect(want, savedH, min, others, screen) {
    const plain = clampRect(want, min, screen);
    const { x, w, h } = plain;
    const y0 = want.y;
    const column = others.filter((o) => o.x < x + w - 0.5 && o.x + o.w > x + 0.5);
    const above = column.filter((o) => o.y + o.h <= y0 + 0.5);
    const below = column.filter((o) => o.y >= y0 + savedH - 0.5);
    /**
     * Tells whether a rect shares rows with a neighbour above or below.
     *
     * @param {{y: number, h: number}} r - the candidate rect
     * @returns {boolean} true when it would cover one
     */
    const hits = (r) => [...above, ...below].some((o) => r.y < o.y + o.h - 0.5 && o.y < r.y + r.h - 0.5);
    if (!hits(plain)) return plain;
    const top = Math.max(MARGIN, ...above.map((o) => o.y + o.h + GAP));
    const bottom = Math.min(screen.h - MARGIN, ...below.map((o) => o.y - GAP));
    const room = bottom - top;
    if (room >= h) return { x, y: Math.max(top, Math.min(y0, bottom - h)), w, h };
    if (room >= min.h) return { x, y: top, w, h: room };
    return plain;
  }

  /**
   * Lays out every widget: each in page order is fitted (fitRect) around the widgets placed
   * before it and the saved spots of the ones after it.
   *
   * @param {Array<{id: string, frac: {x: number, y: number, w: number, h: number}, minW: number, minH: number,
   *   autoH?: number|null, obstacle?: boolean}>} items - widgets in page order: saved rect as screen
   *   fractions, min size in px at 100 % ui scale, the content height asked for (px), and false
   *   obstacle for a widget that is hidden
   * @param {{w: number, h: number}} screen - viewport size in css px
   * @param {number} [scale] - ui scale (1 = 100 %); min sizes grow with it like the content does
   * @returns {Record<string, {x: number, y: number, w: number, h: number}>} px rect per id
   * @example
   * layoutRects([{ id: 'terminal', frac: DEFAULTS.terminal, minW: 420, minH: 220 }], { w: 1920, h: 1080 });
   */
  function layoutRects(items, screen, scale = 1) {
    const prep = items.map((it) => {
      const f = it.frac;
      const min = { w: it.minW * scale, h: it.minH * scale };
      const savedH = f.h * screen.h;
      const want = { x: f.x * screen.w, y: f.y * screen.h, w: f.w * screen.w, h: it.autoH || savedH };
      // the spot a later widget holds before its own turn: saved rect, min width, no growth
      const spot = clampRect({ ...want, h: savedH }, { w: min.w, h: 0 }, screen);
      return { it, min, savedH, want, spot };
    });
    const out = {};
    prep.forEach((p, k) => {
      const others = [];
      prep.forEach((q, j) => { if (j !== k && q.it.obstacle !== false) others.push(j < k ? out[q.it.id] : q.spot); });
      out[p.it.id] = fitRect(p.want, p.savedH, p.min, others, screen);
    });
    return out;
  }

  /**
   * Brings a saved layout up to LAYOUT_VERSION: drops the rects each newer version resets and
   * keeps every other saved rect.
   *
   * @param {Record<string, unknown>} saved - the layout from the companion store
   * @returns {{layout: Record<string, unknown>, dirty: boolean}} the layout to use, and whether it changed (save it back)
   * @example
   * upgradeLayout({ _v: 2, calendar: { x: 0.2, y: 0.2, w: 0.2, h: 0.3 }, media: { x: 0.7, y: 0.7, w: 0.2, h: 0.2 } });
   * // { layout: { _v: 3, calendar: { x: 0.2, y: 0.2, w: 0.2, h: 0.3 } }, dirty: true }
   */
  function upgradeLayout(saved) {
    const next = { ...(saved || {}) };
    const from = Number(next._v) || 1;
    if (from >= LAYOUT_VERSION) return { layout: next, dirty: false };
    for (let v = from + 1; v <= LAYOUT_VERSION; v++) for (const id of RESET_ON_UPGRADE[v] || []) delete next[id];
    next._v = LAYOUT_VERSION;
    return { layout: next, dirty: true };
  }

  // ---------------------------------------------------------------- placement (page)

  /**
   * Reads the ui scale the settings set on :root (--scale).
   *
   * @returns {number} 1 = 100 %
   */
  function uiScale() {
    return parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--scale')) || 1;
  }

  /**
   * Reads a window's saved rect as screen fractions: the saved layout, else the default for the
   * current screen's orientation (defaultsFor).
   *
   * @param {string} id - the window's data-win
   * @returns {{x: number, y: number, w: number, h: number, z?: number}} fractions
   */
  function fracFor(id) {
    return layout[id] || defaultsFor({ w: innerWidth, h: innerHeight }, mediaStyle)[id] || { x: 0.3, y: 0.3, w: 0.25, h: 0.3 };
  }

  /**
   * Reads a window's min size from its markup, in px at 100 % ui scale.
   *
   * @param {HTMLElement} el - the window
   * @returns {{w: number, h: number}} min size
   */
  function minOf(el) {
    return { w: Number(el.dataset.minw || 180), h: Number(el.dataset.minh || 80) };
  }

  /**
   * Draws a window at a rect (drag path: screen clamp only, no neighbour fitting).
   *
   * @param {HTMLElement} el - the window
   * @param {{x: number, y: number, w: number, h: number, z?: number}} r - rect in px
   * @returns {{x: number, y: number, w: number, h: number}} the rect drawn
   */
  function place(el, r) {
    const s = uiScale(), m = minOf(el);
    return draw(el, clampRect(r, { w: m.w * s, h: m.h * s }, { w: innerWidth, h: innerHeight }), r.z);
  }

  /**
   * Sets a window's position, size and stacking.
   *
   * @param {HTMLElement} el - the window
   * @param {{x: number, y: number, w: number, h: number}} r - rect in px
   * @param {number} [z] - saved z-index
   * @returns {{x: number, y: number, w: number, h: number}} the same rect
   */
  function draw(el, r, z) {
    Object.assign(el.style, { left: `${r.x}px`, top: `${r.y}px`, width: `${r.w}px`, height: `${r.h}px` });
    if (z) { el.style.zIndex = z; zTop = Math.max(zTop, z); }
    return r;
  }

  /**
   * Lays out every window (layoutRects) and draws them; a window mid-drag keeps its rect.
   *
   * @returns {void}
   */
  function applyLayout() {
    syncMinimized();
    const els = wins();
    const rects = layoutRects(els.map((el) => {
      const id = el.dataset.win, m = minOf(el);
      return { id, frac: fracFor(id), minW: m.w, minH: m.h, autoH: autoH[id] || null, obstacle: !el.classList.contains('hidden') };
    }), { w: innerWidth, h: innerHeight }, uiScale());
    for (const el of els) {
      if (el.classList.contains('dragging') || el.classList.contains('resizing')) continue;
      draw(el, rects[el.dataset.win], fracFor(el.dataset.win).z);
    }
  }

  /**
   * Lays out every window and refits the terminal to its new size.
   *
   * @returns {void}
   * @example
   * HUD.windows.applyAll(); // after a widget was shown or hidden
   */
  function applyAll() {
    applyLayout();
    HUD.terminal && requestAnimationFrame(HUD.terminal.fitAll);
  }

  /**
   * Saves a window's drawn rect as screen fractions (debounced store.set); a content-driven
   * height keeps the saved or default height instead.
   *
   * @param {HTMLElement} el - the window
   * @returns {void}
   */
  function remember(el) {
    const id = el.dataset.win;
    const r = el.getBoundingClientRect();
    // a content-driven height is never saved: a move or a width change keeps the user's own height
    const saved = fracFor(id);
    layout[id] = {
      x: +(r.left / innerWidth).toFixed(4), y: +(r.top / innerHeight).toFixed(4),
      w: +(r.width / innerWidth).toFixed(4), h: autoH[id] && saved ? saved.h : +(r.height / innerHeight).toFixed(4),
      z: Number(el.style.zIndex) || undefined,
    };
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => HUD.send({ t: 'store.set', key: 'layout', value: layout }), 250);
  }

  // a widget sizes its window to its content (px), or null to go back to the saved height.
  // the top-left stays put and place() keeps the window on screen. mid-drag it only records the
  // height: the drag owns the rect until mouseup, and the widget refits on win-resized
  /**
   * Sizes a window to its content, or back to its saved height; neighbours are respected (fitRect).
   *
   * @param {string} id - the window's data-win
   * @param {number|null} h - wanted height in px, or null for the saved height
   * @returns {void}
   * @example
   * HUD.windows.autoHeight('todo', 520);
   */
  function autoHeight(id, h) {
    if (h) autoH[id] = h; else delete autoH[id];
    applyLayout();
  }

  function front(el) {
    if (Number(el.style.zIndex) !== zTop) el.style.zIndex = ++zTop;
  }

  // Elements inside a window that should keep their own mouse behaviour.
  const INTERACTIVE = 'button, input, textarea, a, .term-tab, .xterm, .cal-day, .todo-item, .note, .no-drag';

  function startDrag(e, el, kind) {
    e.preventDefault();
    e.stopPropagation();
    const start = { mx: e.clientX, my: e.clientY, r: el.getBoundingClientRect() };
    el.classList.add(kind === 'move' ? 'dragging' : 'resizing');
    document.body.classList.add('win-busy');
    const move = (ev) => {
      const dx = ev.clientX - start.mx, dy = ev.clientY - start.my;
      if (kind === 'move') place(el, { x: snap(start.r.left + dx), y: snap(start.r.top + dy), w: start.r.width, h: start.r.height });
      else place(el, { x: start.r.left, y: start.r.top, w: snap(start.r.width + dx), h: snap(start.r.height + dy) });
      if (kind === 'resize' && el.dataset.win === 'terminal') HUD.terminal.fitAll();
    };
    const up = (ev) => {
      // a drag-handle is also a button (e.g. a collapsed widget's icon): after a real move, swallow
      // the click that follows this mouseup so dropping the icon doesn't also toggle it. the
      // listener is dropped on the next tick in case no click comes (released off the element).
      if (kind === 'move' && Math.hypot(ev.clientX - start.mx, ev.clientY - start.my) > 3) {
        const swallow = (c) => { c.stopPropagation(); c.preventDefault(); };
        el.addEventListener('click', swallow, { capture: true, once: true });
        setTimeout(() => el.removeEventListener('click', swallow, { capture: true }), 0);
      }
      document.removeEventListener('mousemove', move);
      document.removeEventListener('mouseup', up);
      el.classList.remove('dragging', 'resizing');
      document.body.classList.remove('win-busy');
      remember(el);
      if (el.dataset.win === 'terminal') HUD.terminal.fitAll();
      el.dispatchEvent(new Event('win-resized'));
    };
    document.addEventListener('mousemove', move);
    document.addEventListener('mouseup', up);
  }

  // wheel scrolling inside windows. wallpaper engine's browser delivers wheel events but never
  // moves an overflow box on its own (the terminal works around the same thing), so the nearest
  // scrollable ancestor is scrolled by hand. with none under the pointer, a window may name the
  // box that should scroll anyway (data-wheel, e.g. the calendar's agenda when wheeling over the
  // month grid). xterm is left alone: it scrolls its own scrollback or forwards mouse reports.
  // a box already at its end in the wheel's direction is skipped, the way a browser chains the
  // scroll outwards: a long textarea or picker list inside a scrolling tab (the issues tab's
  // description) would otherwise swallow the wheel once it hit its end and the tab never moved.
  const canScroll = (n, dy) => (dy > 0 ? n.scrollHeight - n.clientHeight - n.scrollTop > 1 : n.scrollTop > 0);
  function scrollable(el, dy) {
    for (let n = el; n && n !== document.body; n = n.parentElement) {
      if (n.scrollHeight <= n.clientHeight + 1 || !canScroll(n, dy)) continue;
      const oy = getComputedStyle(n).overflowY;
      if (oy === 'auto' || oy === 'scroll') return n;
    }
    return null;
  }
  // the window's named fallback box; only a visible one, since tabbed widgets hide the rest
  const wheelBox = (win, dy) => [...(win?.querySelectorAll('[data-wheel]') || [])].find((b) => b.offsetParent && canScroll(b, dy));
  document.addEventListener('wheel', (e) => {
    if (!e.deltaY || e.defaultPrevented || !(e.target instanceof Element) || e.target.closest('.xterm')) return;
    const box = scrollable(e.target, e.deltaY) || wheelBox(e.target.closest('.win'), e.deltaY);
    if (!box) return;
    e.preventDefault();
    // deltaMode 0 = pixels, 1 = lines, 2 = pages; touchpads send small pixel deltas
    box.scrollTop += e.deltaMode === 1 ? e.deltaY * 20 : e.deltaMode === 2 ? e.deltaY * box.clientHeight : e.deltaY;
  }, { passive: false });

  // The media widget's default spot depends on its style; switching style drops its saved rect.
  function syncMediaStyle() {
    DEFAULTS.media = MEDIA_DEFAULTS[mediaStyle];
    if (!stateLoaded || layout._mediaStyle === mediaStyle) return false;
    delete layout.media;
    layout._mediaStyle = mediaStyle;
    return true;
  }

  function setMediaStyle(style) {
    mediaStyle = style === 'panel' ? 'panel' : 'overlay';
    if (syncMediaStyle()) HUD.send({ t: 'store.set', key: 'layout', value: layout });
    applyAll();
  }

  // ---------------------------------------------------------------- minimize (issue #11)
  // a minimized window keeps its rect (restoring puts it back there) and draws only a round
  // button in its top-right corner (widgets.js adds it, hud.css styles .minimized). which windows
  // are minimized is saved with the layout, as layout._min = { id: true }

  /**
   * Tells whether a window is minimized in the saved layout.
   *
   * @param {string} id - the window's data-win
   * @returns {boolean} true when minimized
   * @example
   * HUD.windows.isMinimized('todo'); // false
   */
  function isMinimized(id) {
    return !!(layout._min && layout._min[id]);
  }

  /**
   * Marks every window minimized or not, from the saved layout.
   *
   * @returns {void}
   */
  function syncMinimized() {
    for (const el of wins()) el.classList.toggle('minimized', isMinimized(el.dataset.win));
  }

  /**
   * Minimizes a window to its round button, or restores it, and saves that with the layout.
   *
   * @param {string} id - the window's data-win
   * @param {boolean} on - true minimizes, false restores
   * @returns {void}
   * @example
   * HUD.windows.setMinimized('todo', true);
   */
  function setMinimized(id, on) {
    if (isMinimized(id) === !!on) return;
    const min = { ...(layout._min || {}) };
    if (on) min[id] = true; else delete min[id];
    layout = { ...layout, _min: min };
    HUD.send({ t: 'store.set', key: 'layout', value: layout });
    applyAll();
    const el = $(`.win[data-win="${id}"]`);
    if (el) el.dispatchEvent(new Event('win-resized'));
  }

  /**
   * Puts one window back at its default spot and size (Reset position in the widget menu).
   *
   * @param {string} id - the window's data-win
   * @returns {void}
   * @example
   * HUD.windows.resetOne('todo');
   */
  function resetOne(id) {
    const next = { ...layout };
    delete next[id];
    layout = next;
    const el = $(`.win[data-win="${id}"]`);
    if (el) el.style.zIndex = '';
    applyAll();
    HUD.send({ t: 'store.set', key: 'layout', value: layout });
    if (el) el.dispatchEvent(new Event('win-resized'));
  }

  /**
   * Puts every window back at its default spot; minimized windows stay minimized.
   *
   * @returns {void}
   */
  function reset() {
    layout = { _v: LAYOUT_VERSION, _mediaStyle: mediaStyle, ...(layout._min ? { _min: layout._min } : {}) };
    for (const el of wins()) el.style.zIndex = '';
    zTop = 10;
    applyAll();
    HUD.send({ t: 'store.set', key: 'layout', value: layout });
    for (const el of wins()) el.dispatchEvent(new Event('win-resized'));
  }

  function setLocked(on) {
    document.body.classList.toggle('layout-locked', on);
    $('#dock-lock').textContent = on ? 'Unlock layout' : 'Lock layout';
    try { localStorage.setItem('hud.layoutLocked', on ? '1' : ''); } catch { /* ignore */ }
  }

  function start() {
    for (const el of wins()) {
      el.append(Object.assign(document.createElement('div'), { className: 'win-resize', title: 'Resize' }));
      el.addEventListener('mousedown', (e) => {
        front(el);
        if (locked() || e.button !== 0) return;
        if (e.target.classList.contains('win-resize')) return startDrag(e, el, 'resize');
        const onBar = e.target.closest('.win-bar, .term-hints');
        const frameless = el.classList.contains('frameless');
        // .drag-handle: an interactive element that should still move its window (a collapsed icon)
        if (((onBar || frameless) && !e.target.closest(INTERACTIVE)) || e.target.closest('.drag-handle')) startDrag(e, el, 'move');
      });
    }
    $('#dock-lock').addEventListener('click', () => setLocked(!locked()));
    $('#dock-reset').addEventListener('click', reset);
    try { setLocked(localStorage.getItem('hud.layoutLocked') === '1'); } catch { setLocked(false); }

    HUD.on('state', (m) => {
      const up = upgradeLayout(m.layout);
      layout = up.layout;
      stateLoaded = true;
      if (up.dirty) layout._mediaStyle = mediaStyle;
      const dirty = syncMediaStyle() || up.dirty;
      if (dirty) HUD.send({ t: 'store.set', key: 'layout', value: layout });
      applyAll();
    });
    HUD.on('store', (m) => { if (m.key === 'layout') { layout = m.value || {}; applyAll(); } });
    window.addEventListener('resize', applyAll);
    applyAll();
  }

  return { start, reset, resetOne, isMinimized, setMinimized, applyAll, setMediaStyle, autoHeight, clampRect, fitRect, layoutRects, upgradeLayout, defaultsFor, DEFAULTS, MEDIA_DEFAULTS, LAYOUT_VERSION, MARGIN, GAP };
})();
