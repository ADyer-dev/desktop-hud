/*
 * Pulse widget (issue #6): today's Claude spend, burn rate per hour, the 5-hour and 7-day limit
 * bars with reset countdowns, and the health score with its heaviest detractor. The companion
 * subscribes to airhub (companion/src/pulse.js), validates the data and sends it here as
 * { online, skew, snapshot }: in the hello state (m.pulse) and on every change (t: 'pulse').
 * A click on the body opens the airhub pulse page; the companion owns that url.
 */
HUD.pulse = (function () {
  const { $, h } = HUD;
  const DASH = '–';
  /** @type {{online: boolean, skew: number, snapshot: ({serverNow: number, sources: Object<string, {value: ?Object, at: ?number, stale: boolean, error: ?string}>}|null)}} */
  let view = { online: false, skew: 0, snapshot: null };

  /**
   * Formats dollars with two decimals.
   *
   * @param {number} n - an amount in usd
   * @returns {string} e.g. "$40.20"
   */
  function usd(n) {
    return '$' + n.toFixed(2);
  }

  /**
   * Formats the time until a reset, coarse enough to read at a glance.
   *
   * @param {number} ms - milliseconds until the reset; zero or less means it is due
   * @returns {string} "now", "47m", "1h 47m" or "3d 4h"
   */
  function countdown(ms) {
    if (ms <= 0) return 'now';
    const m = Math.floor(ms / 60000);
    if (m < 60) return `${m}m`;
    const hrs = Math.floor(m / 60);
    if (hrs < 24) return `${hrs}h ${m % 60}m`;
    return `${Math.floor(hrs / 24)}d ${hrs % 24}h`;
  }

  /**
   * Returns one source's state when it carries a value.
   *
   * @param {string} name - burn, limits or health
   * @returns {?{value: Object, stale: boolean}} the state, null while starting, failed or absent
   */
  function source(name) {
    const s = view.snapshot && view.snapshot.sources ? view.snapshot.sources[name] : null;
    return s && s.value ? s : null;
  }

  /**
   * Fills one limit row: label, percent, reset countdown and the bar.
   *
   * @param {HTMLElement} el - the row (#pulse-five or #pulse-seven)
   * @param {string} label - "5h" or "7d"
   * @param {?{used_percentage: number, resets_at: number}} win - the window, null when unknown
   * @param {boolean} stale - whether the limits source is stale
   * @returns {void}
   */
  function renderLimit(el, label, win, stale) {
    const pct = win ? Math.max(0, Math.min(100, win.used_percentage)) : 0;
    const resetIn = win ? countdown(win.resets_at * 1000 - (Date.now() + view.skew)) : '';
    const fill = h('div', { class: 'pulse-fill' });
    fill.style.width = `${Math.round(pct)}%`;
    el.className = 'pulse-limit' + (pct >= 80 ? ' hot' : pct >= 50 ? ' warm' : '') + (stale ? ' stale' : '');
    el.replaceChildren(
      h('div', { class: 'pulse-limit-top' },
        h('span', { class: 'pulse-label' }, label),
        h('span', { class: 'pulse-pct' }, win ? `${Math.round(win.used_percentage)}%` : DASH),
        h('span', { class: 'spacer' }),
        h('span', { class: 'pulse-reset' }, win ? `resets in ${resetIn}` : '')),
      h('div', { class: 'pulse-track' }, fill));
  }

  /**
   * Fills the health line with the score and the detractor worth the most points.
   *
   * @param {?{value: {score: number, detractors: Array<{points: number, reason: string, fix: string}>}, stale: boolean}} s - the health source
   * @returns {void}
   */
  function renderHealth(s) {
    const el = $('#pulse-health');
    el.classList.toggle('stale', !!(s && s.stale));
    if (!s) { el.replaceChildren(h('span', { class: 'pulse-score' }, DASH), h('span', { class: 'pulse-label' }, 'health')); return; }
    const top = s.value.detractors.reduce(
      /** @param {?{points: number}} a - heaviest so far @param {{points: number}} d - next @returns {?{points: number}} the heavier */
      (a, d) => (!a || d.points > a.points ? d : a), null);
    el.replaceChildren(
      h('span', { class: 'pulse-score' }, String(Math.round(s.value.score))),
      h('span', { class: 'pulse-label' }, 'health'),
      top ? h('span', { class: 'pulse-detractor', title: top.fix ? `Fix: ${top.fix}` : null }, `−${top.points} ${top.reason}`) : null);
  }

  /**
   * Renders the whole panel from the latest view.
   *
   * @returns {void}
   */
  function render() {
    const burn = source('burn');
    $('#pulse-today').textContent = burn ? usd(burn.value.todayUsd) : DASH;
    $('#pulse-rate').textContent = burn && typeof burn.value.ratePerHour === 'number' ? `${usd(burn.value.ratePerHour)}/h` : '';
    $('#pulse-spend').classList.toggle('stale', !!(burn && burn.stale));
    const limits = source('limits');
    renderLimit($('#pulse-five'), '5h', limits ? limits.value.five_hour : null, !!(limits && limits.stale));
    renderLimit($('#pulse-seven'), '7d', limits ? limits.value.seven_day : null, !!(limits && limits.stale));
    renderHealth(source('health'));
    $('#pulse-status').textContent = view.online ? '' : 'airhub offline';
    $('#pulse-body').classList.toggle('offline', !view.online);
  }

  /**
   * Takes a view from the companion, ignoring anything that is not one.
   *
   * @param {unknown} v - { online, skew, snapshot } from the state or a pulse message
   * @returns {void}
   */
  function update(v) {
    if (!v || typeof v !== 'object') return;
    view = { online: v.online === true, skew: Number(v.skew) || 0, snapshot: v.snapshot && typeof v.snapshot === 'object' ? v.snapshot : null };
    render();
  }

  /**
   * Asks the companion to open the airhub pulse page; the body shakes when it cannot.
   *
   * @returns {Promise<void>} settles once the companion answered or the request timed out
   */
  async function open() {
    const body = $('#pulse-body');
    const r = await HUD.request({ t: 'pulse.open' }, 5000);
    if (!r || !r.ok) { body.classList.add('nope'); setTimeout(/** @returns {void} */ () => body.classList.remove('nope'), 500); }
  }

  // the settings sheet's status line (widgets.js): whether airhub's stream is reaching the panel
  HUD.widgets.register('pulse', {
    title: 'Pulse',
    status: /** @returns {{state: 'ok'|'warn', text: string}} the airhub connection */ () => (view.online
      ? { state: 'ok', text: 'Live from airhub' }
      : { state: 'warn', text: 'airhub offline: spend, limits and health are not updating' }),
  });

  /**
   * Wires the click-through and the companion messages, and keeps the countdowns current.
   *
   * @returns {void}
   */
  function start() {
    $('#pulse-body').addEventListener('click', open);
    HUD.on('state', /** @param {{pulse?: unknown}} m - the hello state @returns {void} */ (m) => update(m.pulse));
    HUD.on('pulse', update);
    setInterval(render, 30000); // reset countdowns tick in minutes
    render();
  }

  return { start };
})();
