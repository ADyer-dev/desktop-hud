HUD.clock = (function () {
  const { $, props } = HUD;
  const pad = (n) => String(n).padStart(2, '0');

  function weekNumber(d) {
    const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
    t.setUTCDate(t.getUTCDate() + 4 - (t.getUTCDay() || 7));
    return Math.ceil(((t - Date.UTC(t.getUTCFullYear(), 0, 1)) / 86400000 + 1) / 7);
  }

  function render() {
    const now = new Date();
    let hours = now.getHours();
    let ampm = '';
    if (!props.clock_24h) { ampm = hours >= 12 ? 'PM' : 'AM'; hours = hours % 12 || 12; }
    $('#clock-hm').textContent = `${props.clock_24h ? pad(hours) : hours}:${pad(now.getMinutes())}`;
    $('#clock-s').textContent = props.clock_seconds ? pad(now.getSeconds()) : '';
    $('#clock-ampm').textContent = ampm;
    const date = now.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' });
    $('#clock-date').innerHTML = `${date} &middot; <b>W${weekNumber(now)}</b>`;
  }

  function start() {
    render();
    // Align ticks to the wall-clock second.
    setTimeout(function tick() { render(); setTimeout(tick, 1000 - (Date.now() % 1000)); }, 1000 - (Date.now() % 1000));
    HUD.onProps(render);
  }
  return { start };
})();
