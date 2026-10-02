/* Hero clock: big tracked day name + date · time, sized to its window. */
HUD.clock = (function () {
  const { $, props } = HUD;
  const pad = (n) => String(n).padStart(2, '0');
  let dayText = '';

  /**
   * Draws the day name, the date and the time from the clock settings.
   *
   * @returns {void}
   */
  function render() {
    const now = new Date();
    const day = now.toLocaleDateString('en-US', { weekday: 'long' }).toUpperCase();
    if (day !== dayText) { dayText = day; $('#clock-day').textContent = day; fit(); }
    let h = now.getHours(), suffix = '';
    if (!props.clock_24h) { suffix = h >= 12 ? ' PM' : ' AM'; h = h % 12 || 12; }
    $('#clock-time').textContent = `${props.clock_24h ? pad(h) : h}:${pad(now.getMinutes())}${props.clock_seconds ? ':' + pad(now.getSeconds()) : ''}${suffix}`;
    $('#clock-date').textContent = now.toLocaleDateString('en-US', { month: 'short', day: '2-digit', year: 'numeric' }).replace(',', '');
  }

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

  // the worked example of the widget registry (docs/widgets.md): the clock's two settings live in
  // its sheet, not the global panel. they stay in settings.js SCHEMA because they are wallpaper
  // engine properties too (project.json parity), so they are listed here by key
  HUD.widgets.register('clock', {
    title: 'Clock',
    icon: HUD.widgets.ICONS.clock,
    settings: ['clock_24h', 'clock_seconds'],
    status,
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
    HUD.onProps(render);
    requestAnimationFrame(pulse);
  }
  return { start };
})();
