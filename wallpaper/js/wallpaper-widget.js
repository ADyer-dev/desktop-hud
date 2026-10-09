/*
 * Wallpaper widget (issue #12): the controller of the background folder shuffle (backgrounds.js).
 * It names the picture on screen and has previous, pause / resume, next, favourite (shown about
 * three times as often) and hide from the rotation (with Undo in a toast). Favourites, hidden
 * pictures and the pause live in the companion store under `wallpaper`, keyed by file name.
 * Its sheet holds the folder and the interval (they stay in the global panel's Look group too).
 *
 * Ctrl+Alt+Right is the next picture from anywhere on the desktop: the helper relays it as a hot
 * key while no widget has the keyboard (HudHelper.cs), and a browser gets it as a normal key.
 * While a widget has the keyboard the chord is that widget's (the terminal switches tabs with it).
 *
 * The widget is out of sight while no folder is set (#w-wallpaper.idle), and show_wallpaper hides
 * it like any other widget. Tests: companion/test/wallpaper-widget.test.mjs
 */
HUD.wallpaperWidget = (function () {
  const { $ } = HUD;

  // glyphs: svg path data on a 24 px grid, stroked (hud.css .wp-controls svg)
  const GLYPHS = {
    widget: 'M3.5 5h17v14h-17z M3.5 16l5-5 4 4 2.5-2.5 5.5 5.5 M15.5 8a1.5 1.5 0 1 0 0 3a1.5 1.5 0 1 0 0-3z',
    prev: 'M14.5 6l-6 6 6 6',
    next: 'M9.5 6l6 6-6 6',
    pause: 'M9 6.5v11 M15 6.5v11',
    play: 'M8.5 6v12l9.5-6z',
    fav: 'M12 4l2.4 4.9 5.4.8-3.9 3.8.9 5.4L12 16.4l-4.8 2.5.9-5.4-3.9-3.8 5.4-.8z',
    hide: 'M3.5 3.5l17 17 M10.6 5.6A9 9 0 0 1 12 5.5c4.6 0 7.9 4 8.9 6.5a12 12 0 0 1-2.3 3.2 M6.7 6.9C4.9 8.1 3.7 10 3.1 12c1 2.5 4.3 6.5 8.9 6.5 1.7 0 3.2-.5 4.5-1.3 M9.9 9.9a3 3 0 0 0 4.2 4.2',
  };

  /**
   * Tells whether a key is the next-picture chord: Ctrl+Alt+Right, no Shift.
   *
   * @param {{vk: number, ctrl: boolean, alt: boolean, shift: boolean}} k - a key (relayed, or read from a KeyboardEvent)
   * @returns {boolean} true for the chord
   * @example
   * isNextChord({ vk: 39, ctrl: true, alt: true, shift: false }); // true
   */
  function isNextChord(k) {
    return k.vk === 39 && !!k.ctrl && !!k.alt && !k.shift;
  }

  /**
   * Builds an svg glyph.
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
   * Describes the widget for its settings sheet's status line.
   *
   * @returns {{state: 'ok'|'warn'|'off', text: string}} the status
   */
  function status() {
    const B = HUD.backgrounds;
    if (!B.hasFolder(HUD.props)) return { state: 'off', text: 'No background folder: type one below' };
    const err = B.folderError();
    if (err) return { state: 'warn', text: err };
    const m = B.marks();
    const n = B.count(), hidden = Object.keys(m.hidden).length, favs = Object.keys(m.favorites).length;
    const parts = [`${n} picture${n === 1 ? '' : 's'} in the rotation`];
    if (favs) parts.push(`${favs} favourite${favs === 1 ? '' : 's'}`);
    if (hidden) parts.push(`${hidden} hidden`);
    if (B.isHeld()) parts.push('paused');
    return { state: 'ok', text: parts.join(' · ') };
  }

  // the registry (docs/widgets.md): its own sheet with the folder and the interval
  HUD.widgets.register('wallpaper', {
    title: 'Wallpaper',
    icon: GLYPHS.widget,
    settings: ['background_folder', 'background_shuffle_minutes'],
    status,
  });

  /**
   * Draws the widget from the shuffle's state: the file name (or the folder error), the count,
   * the pause and favourite states, and which buttons can act.
   *
   * @returns {void}
   */
  function render() {
    const B = HUD.backgrounds;
    const win = $('#w-wallpaper');
    const folder = B.hasFolder(HUD.props);
    const was = win.classList.contains('idle');
    win.classList.toggle('idle', !folder);
    const cur = B.current();
    const err = B.folderError();
    const name = $('#wp-name');
    name.classList.toggle('error', !!err);
    name.textContent = err || cur || 'Loading the folder…';
    name.title = err || cur || '';
    $('#wp-count').textContent = folder && !err ? String(B.count()) : '';
    $('#wp-status').textContent = B.isHeld() ? 'Paused' : '';
    const btn = (k) => win.querySelector(`[data-wp="${k}"]`);
    const held = B.isHeld();
    btn('pause').replaceChildren(glyph(held ? GLYPHS.play : GLYPHS.pause));
    btn('pause').setAttribute('aria-pressed', String(held));
    btn('pause').title = held ? 'Resume shuffle' : 'Pause shuffle';
    btn('pause').setAttribute('aria-label', btn('pause').title);
    const fav = !!cur && B.isFavorite(cur);
    btn('fav').setAttribute('aria-pressed', String(fav));
    btn('fav').title = fav ? 'Favourite: click to unmark' : 'Favourite: shown more often';
    btn('prev').disabled = !B.canPrev();
    for (const k of ['next', 'fav', 'hide']) btn(k).disabled = !cur;
    if (was !== !folder && started) HUD.windows.applyAll(); // the free spot changes for growing neighbours
  }

  /**
   * Hides the picture on screen from the rotation, moves on, and offers Undo.
   *
   * @returns {void}
   */
  function hideCurrent() {
    const B = HUD.backgrounds;
    const name = B.current();
    if (!name) return;
    B.setHidden(name, true);
    B.next();
    HUD.toast(`${name} hidden from the rotation`, {
      undo: /** @returns {void} puts the picture back and on screen */ () => { B.setHidden(name, false); B.show(name); },
    });
  }

  /**
   * Runs one button's action.
   *
   * @param {string} action - prev | pause | next | fav | hide
   * @returns {void}
   */
  function act(action) {
    const B = HUD.backgrounds;
    const cur = B.current();
    if (action === 'prev') B.prev();
    else if (action === 'next') B.next();
    else if (action === 'pause') B.hold();
    else if (action === 'fav' && cur) B.setFavorite(cur, !B.isFavorite(cur));
    else if (action === 'hide') hideCurrent();
  }

  /**
   * Tells whether the browser focus is in a place that types (a text box or the terminal).
   *
   * @param {Element|null} el - document.activeElement
   * @returns {boolean} true when a key there belongs to that element
   */
  function typing(el) {
    return !!el && (el.matches('input, textarea, select, [contenteditable="true"]') || !!el.closest('.xterm'));
  }

  let started = false;

  /**
   * Fills the buttons, follows the shuffle and the show setting, and binds Ctrl+Alt+Right.
   *
   * @returns {void}
   * @example
   * HUD.wallpaperWidget.start(); // main.js, after HUD.backgrounds.start()
   */
  function start() {
    const win = $('#w-wallpaper');
    for (const k of ['prev', 'next', 'fav', 'hide']) win.querySelector(`[data-wp="${k}"]`).append(glyph(GLYPHS[k]));
    win.querySelector('.wp-controls').addEventListener('click', /** @param {MouseEvent} e - the click @returns {void} */ (e) => {
      const b = e.target instanceof Element ? e.target.closest('[data-wp]') : null;
      if (b && !b.disabled) act(b.dataset.wp);
    });
    // a click on the error or the empty name opens the sheet, where the folder is typed
    $('#wp-name').addEventListener('click', /** @returns {void} */ () => { if (HUD.backgrounds.folderError()) HUD.widgets.openSheet('wallpaper'); });
    HUD.backgrounds.onChange(render);
    HUD.onProps(/** @param {Record<string, unknown>} p - the effective props @param {string[]} [changed] - the keys that moved @returns {void} */ (p, changed) => {
      win.classList.toggle('hidden', p.show_wallpaper === false);
      if (started && changed && changed.includes('show_wallpaper')) HUD.windows.applyAll();
      render();
    });
    // relayed keys: the helper marks the chord hot while nothing has the keyboard
    HUD.input.intercept(/** @param {{vk: number, ctrl: boolean, alt: boolean, shift: boolean, hot?: boolean}} k - a relayed key @returns {boolean} true when it was the chord for the wallpaper */
      (k) => {
        if (!isNextChord(k) || (!k.hot && HUD.input.active())) return false;
        HUD.backgrounds.next();
        return true;
      });
    // browser keys: the chord is the wallpaper's unless something that types has the focus
    document.addEventListener('keydown', /** @param {KeyboardEvent} e - the key @returns {void} */ (e) => {
      if (e.key !== 'ArrowRight' || !isNextChord({ vk: 39, ctrl: e.ctrlKey, alt: e.altKey, shift: e.shiftKey })) return;
      if (typing(document.activeElement) || HUD.input.active()) return;
      e.preventDefault();
      HUD.backgrounds.next();
    });
    started = true;
    render();
  }

  return { start, isNextChord };
})();
