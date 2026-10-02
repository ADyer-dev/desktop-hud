/* Hero clock: big tracked day name + date · time, sized to its window, styled from its sheet. */
HUD.clock = (function () {
  const { $, $$, props } = HUD;
  const S = HUD.clockStyle;
  let dayText = '';

  // the style settings (clock-style.js) are hud-only: their defaults are defined here, at load,
  // so a value saved before this page loaded applies at once (core.js defineDefaults)
  HUD.settings.defineDefaults(S.DEFAULTS);

  /**
   * Draws the day name, the date and the time into the clock and into any preview of it (every
   * .hero-clock: the widget, and the clock sheet's preview while it is open).
   *
   * @returns {void}
   */
  function render() {
    const now = new Date();
    const day = S.dayName(now);
    const date = S.formatDate(now, props.clock_pattern);
    const time = S.formatTime(now, { h24: !!props.clock_24h, seconds: !!props.clock_seconds });
    for (const root of $$('.hero-clock')) {
      root.querySelector('.hero-day').textContent = day;
      root.querySelector('.hero-date').textContent = date;
      root.querySelector('.hero-time').textContent = time;
    }
    if (day !== dayText) { dayText = day; fit(); }
  }

  /**
   * Sets the style variables from the settings on every .hero-clock; a setting at its default
   * removes its variable, so hud.css shows the default look.
   *
   * @returns {void}
   */
  function applyStyle() {
    const vars = S.styleVars(props);
    for (const root of $$('.hero-clock')) {
      for (const [name, v] of Object.entries(vars)) {
        if (v === null) root.style.removeProperty(name); else root.style.setProperty(name, v);
      }
    }
  }

  /**
   * Restyles and redraws every clock now (the sheet calls it once its preview exists).
   *
   * @returns {void}
   */
  function refresh() { applyStyle(); render(); }

  /**
   * Sizes the display font from the window box: Anurati glyphs + 0.18em tracking ≈ 1.25em per char.
   *
   * @returns {void}
   */
  function fit() {
    const el = $('#w-clock');
    const w = el.clientWidth * 0.94, h = el.clientHeight;
    const size = Math.max(18, Math.min(w / (Math.max(dayText.length, 6) * 1.25), h / 1.75));
    el.style.setProperty('--hero-size', `${size.toFixed(1)}px`);
  }

  /**
   * Audio-reactive RGB split on the day name, mirroring the background effect; runs every frame.
   *
   * @returns {void}
   */
  function pulse() {
    requestAnimationFrame(pulse);
    const intensity = Number(props.theme_glitch ?? 25) / 100;
    const ca = props.theme_audio === false ? 0 : Math.pow(HUD.audio.beat, 1.5) * 5 * intensity;
    $('#w-clock').style.setProperty('--ca', ca.toFixed(2));
  }

  /**
   * Describes the clock for its settings sheet: it needs nothing but the local time zone.
   *
   * @returns {{state: 'ok', text: string}} always ok
   */
  function status() {
    let zone = '';
    try { zone = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch { /* no intl zone data */ }
    return { state: 'ok', text: zone ? `Local time, ${zone}` : 'Local time' };
  }

  // the worked example of the widget registry (docs/widgets.md): 24-hour and seconds live in its
  // sheet, not the global panel. they stay in settings.js SCHEMA because they are wallpaper
  // engine properties too (project.json parity), so they are listed here by key. the style
  // editor (clock-sheet.js) draws itself under them
  HUD.widgets.register('clock', {
    title: 'Clock',
    icon: HUD.widgets.ICONS.clock,
    settings: ['clock_24h', 'clock_seconds'],
    status,
    render: /** @param {HTMLElement} el - the sheet's own area @returns {void} */ (el) => HUD.clockSheet.render(el),
  });

  /**
   * Starts the tick, the fit-to-box and the beat effect.
   *
   * @returns {void}
   */
  function start() {
    render();
    setTimeout(function tick() { render(); setTimeout(tick, 1000 - (Date.now() % 1000)); }, 1000 - (Date.now() % 1000));
    new ResizeObserver(fit).observe($('#w-clock'));
    document.fonts && document.fonts.ready.then(fit);
    HUD.onProps(/** @param {object} p - the props @param {string[]} changed - keys that moved @returns {void} */ (p, changed) => {
      if (changed.some((k) => k.startsWith('clock_'))) applyStyle();
      render();
    });
    requestAnimationFrame(pulse);
  }
  return { start, refresh };
})();
