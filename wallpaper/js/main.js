(function () {
  const { $, onProps } = HUD;
  const root = document.documentElement;

  const WIDGETS = { show_clock: 'w-clock', show_calendar: 'w-calendar', show_media: 'w-media', show_todo: 'w-todo', show_notifications: 'w-notifications', show_terminal: 'w-terminal' };

  /**
   * Turns a background path setting into a url the page may load.
   *
   * @param {unknown} v - the setting: a windows path, a file/http(s)/blob url, or a path relative to the wallpaper folder
   * @returns {string} the url, or '' when empty or when it names any other scheme (javascript:, data:, chrome:, ...)
   * @remarks relative paths resolve the same whether the page is file:// (we) or served by the companion
   */
  const fileUrl = (v) => {
    const s = String(v || '').replace(/^file:\/+/, '');
    if (!s) return '';
    if (/^[a-z]:[\\/]/i.test(s)) return 'file:///' + s;
    // any other scheme is refused: the setting is a file location, never script or a browser page
    if (/^[a-z][a-z0-9+.-]*:/i.test(s) && !/^(https?|blob):/i.test(s)) return '';
    return s;
  };

  /**
   * Applies the effective properties to the page: accent, glass, scale, background and which widgets show.
   *
   * @param {Record<string, unknown>} p - the effective props (HUD.props)
   * @param {string[]} [changed] - the keys that moved; every key on the first call
   * @returns {void}
   */
  function applyProps(p, changed) {
    const rgb = String(p.schemecolor || '0.92 0.92 0.92').split(' ').map((c) => Math.round(Number(c) * 255));
    root.style.setProperty('--accent', `rgb(${rgb.join(' ')})`);
    root.style.setProperty('--accent-rgb', rgb.join(' '));
    root.style.setProperty('--panel-alpha', String(Number(p.panel_opacity) / 100));
    root.style.setProperty('--scale', String(Number(p.ui_scale) / 100));

    // Custom image/video background only when the theme is off and no background folder is set
    // (the folder shuffle, backgrounds.js, wins over both and keeps the theme off too).
    const custom = p.use_theme === false && !HUD.backgrounds.hasFolder(p);
    const img = $('#bg-image'), vid = $('#bg-video');
    const videoSrc = custom ? fileUrl(p.background_video) : '';
    const imageSrc = custom ? fileUrl(p.background_image) : '';
    if (videoSrc) { if (vid.getAttribute('src') !== videoSrc) vid.src = videoSrc; vid.classList.add('on'); }
    else { vid.removeAttribute('src'); vid.classList.remove('on'); }
    if (!videoSrc && imageSrc) { img.src = imageSrc; img.classList.add('on'); } else img.classList.remove('on');
    const blur = Number(p.background_blur);
    const shuffle = $('#bg-shuffle');
    img.style.filter = vid.style.filter = shuffle.style.filter = blur ? `blur(${blur}px)` : '';
    img.style.transform = vid.style.transform = shuffle.style.transform = blur ? 'scale(1.05)' : '';
    $('#bg-dim').style.background = `rgb(0 0 0 / ${Number(p.background_dim) / 100})`;

    for (const [prop, id] of Object.entries(WIDGETS)) $('#' + id).classList.toggle('hidden', p[prop] === false);
    // a hidden widget frees its spot for a growing neighbour, and min sizes follow the ui scale
    if (!changed || changed.some((k) => k === 'ui_scale' || k in WIDGETS)) HUD.windows.applyAll();
    else requestAnimationFrame(() => HUD.terminal.fitAll());
  }

  onProps(applyProps);
  HUD.desktopHost.start(); // desktop mode (HudHost): transparent page, desktop right-click menu
  HUD.scene.start();
  // still mode (companion/tools/set-lockscreen.mjs): only the background is wanted, and there is
  // no companion to talk to, so no widget starts and nothing connects
  if (HUD.still) return;
  HUD.backgrounds.start(); // the folder shuffle; listens for the companion's state, so before connect
  HUD.wallpaperWidget.start(); // its controller widget: buttons, Ctrl+Alt+Right, show/idle
  HUD.settingsPanel.start();
  HUD.windows.start();
  HUD.widgets.start(); // menus, minimize buttons and sheets for every window (after windows.js)
  HUD.clock.start();
  HUD.calendar.start();
  HUD.media.start();
  HUD.todo.start();
  HUD.notifications.start();
  HUD.terminal.start();
  HUD.connect();
})();
