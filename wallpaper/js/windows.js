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

  // Defaults for a 16:9 screen, arranged around the portrait (face ≈ 45–70% x).
  const DEFAULTS = {
    clock:         { x: 0.325, y: 0.030, w: 0.350, h: 0.150 },
    terminal:      { x: 0.010, y: 0.020, w: 0.330, h: 0.680 },
    calendar:      { x: 0.010, y: 0.720, w: 0.150, h: 0.255 },
    notifications: { x: 0.770, y: 0.020, w: 0.220, h: 0.390 },
    todo:          { x: 0.770, y: 0.425, w: 0.220, h: 0.290 },
    media:         { x: 0.385, y: 0.800, w: 0.230, h: 0.120 }, // overlay, under the chin
    // pulse: bottom-left, between the calendar and the media overlay, under the terminal
    pulse:         { x: 0.170, y: 0.715, w: 0.200, h: 0.260 },
    // settings cog: bottom-right corner, clear of the right column. its size is fixed in css
    // (.icon-widget), w/h here only keep the clamp in place() honest
    settings:      { x: 0.975, y: 0.950, w: 0.018, h: 0.032 },
  };
  const MEDIA_DEFAULTS = {
    overlay: DEFAULTS.media,
    panel: { x: 0.770, y: 0.735, w: 0.220, h: 0.160 },
  };
  // Bump when a widget's design changes enough that its saved rect no longer fits.
  const LAYOUT_VERSION = 3;
  const RESET_ON_UPGRADE = ['media']; // v3: media back to overlay by default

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

  function rectFor(id) {
    const f = layout[id] || DEFAULTS[id] || { x: 0.3, y: 0.3, w: 0.25, h: 0.3 };
    return { x: f.x * innerWidth, y: f.y * innerHeight, w: f.w * innerWidth, h: autoH[id] || f.h * innerHeight, z: f.z };
  }

  function place(el, r) {
    const minW = Number(el.dataset.minw || 180), minH = Number(el.dataset.minh || 80);
    const w = Math.max(minW, Math.min(r.w, innerWidth - MARGIN * 2));
    const h = Math.max(minH, Math.min(r.h, innerHeight - MARGIN * 2));
    const x = Math.max(MARGIN, Math.min(r.x, innerWidth - w - MARGIN));
    const y = Math.max(MARGIN, Math.min(r.y, innerHeight - h - MARGIN));
    Object.assign(el.style, { left: `${x}px`, top: `${y}px`, width: `${w}px`, height: `${h}px` });
    if (r.z) { el.style.zIndex = r.z; zTop = Math.max(zTop, r.z); }
    return { x, y, w, h };
  }

  function applyAll() {
    for (const el of wins()) place(el, rectFor(el.dataset.win));
    HUD.terminal && requestAnimationFrame(HUD.terminal.fitAll);
  }

  function remember(el) {
    const id = el.dataset.win;
    const r = el.getBoundingClientRect();
    // a content-driven height is never saved: a move or a width change keeps the user's own height
    const saved = layout[id] || DEFAULTS[id];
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
  function autoHeight(id, h) {
    if (h) autoH[id] = h; else delete autoH[id];
    const el = $(`.win[data-win="${id}"]`);
    if (!el || el.classList.contains('dragging') || el.classList.contains('resizing')) return;
    place(el, rectFor(id));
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

  function reset() {
    layout = { _v: LAYOUT_VERSION, _mediaStyle: mediaStyle };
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
      layout = m.layout || {};
      stateLoaded = true;
      let dirty = false;
      if ((layout._v || 1) < LAYOUT_VERSION) {
        for (const id of RESET_ON_UPGRADE) delete layout[id];
        layout._v = LAYOUT_VERSION;
        layout._mediaStyle = mediaStyle;
        dirty = true;
      }
      dirty = syncMediaStyle() || dirty;
      if (dirty) HUD.send({ t: 'store.set', key: 'layout', value: layout });
      applyAll();
    });
    HUD.on('store', (m) => { if (m.key === 'layout') { layout = m.value || {}; applyAll(); } });
    window.addEventListener('resize', applyAll);
    applyAll();
  }

  return { start, reset, applyAll, setMediaStyle, autoHeight };
})();
