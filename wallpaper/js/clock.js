/* Hero clock: big tracked day name + date · time, sized to its window. */
HUD.clock = (function () {
  const { $, props } = HUD;
  const pad = (n) => String(n).padStart(2, '0');
  let dayText = '';

  function render() {
    const now = new Date();
    const day = now.toLocaleDateString('en-US', { weekday: 'long' }).toUpperCase();
    if (day !== dayText) { dayText = day; $('#clock-day').textContent = day; fit(); }
    let h = now.getHours(), suffix = '';
    if (!props.clock_24h) { suffix = h >= 12 ? ' PM' : ' AM'; h = h % 12 || 12; }
    $('#clock-time').textContent = `${props.clock_24h ? pad(h) : h}:${pad(now.getMinutes())}${props.clock_seconds ? ':' + pad(now.getSeconds()) : ''}${suffix}`;
    $('#clock-date').textContent = now.toLocaleDateString('en-US', { month: 'short', day: '2-digit', year: 'numeric' }).replace(',', '');
  }

  // Size the display font from the window box: Anurati glyphs + 0.18em tracking ≈ 1.25em per char.
  function fit() {
    const el = $('#w-clock');
    const w = el.clientWidth * 0.94, h = el.clientHeight;
    const size = Math.max(18, Math.min(w / (Math.max(dayText.length, 6) * 1.25), h / 1.75));
    el.style.setProperty('--hero-size', `${size.toFixed(1)}px`);
  }

  // Audio-reactive RGB split on the day name, mirroring the background effect.
  function pulse() {
    requestAnimationFrame(pulse);
    const intensity = Number(props.theme_glitch ?? 25) / 100;
    const ca = props.theme_audio === false ? 0 : Math.pow(HUD.audio.beat, 1.5) * 5 * intensity;
    $('#w-clock').style.setProperty('--ca', ca.toFixed(2));
  }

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
