/*
 * Pulse widget (issue #6): today's Claude spend, burn rate per hour, the 5-hour and 7-day limit
 * bars with reset countdowns, and the health score with its heaviest detractor. The companion
 * subscribes to airhub (companion/src/pulse.js), validates the data and sends it here as
 * { online, skew, snapshot }: in the hello state (m.pulse) and on every change (t: 'pulse').
 * A click on the body opens the airhub pulse page; the companion owns that url.
 *
 * Panel states (issue #19): bars are neutral under 50%, amber from 50%, red from 80% (level);
 * stale data says how old it is in the bar's status slot, and a failed source shows its error in
 * its own row.
 * The sheet (issue #15) picks which rows show and turns on the accent tint (issue #21): the HUD
 * accent follows the 5-hour bar to amber and red. The tint is off by default.
 */
HUD.pulse = (function () {
  const { $, h } = HUD;
  const DASH = '–';
  const WARM = 50, HOT = 80;
  // what the note calls each source
  const SOURCE_LABEL = { burn: 'spend', limits: 'limits', health: 'health' };
  // the rows the sheet can hide: setting -> element id
  const ROWS = { pulse_show_spend: 'pulse-spend', pulse_show_five: 'pulse-five', pulse_show_seven: 'pulse-seven', pulse_show_health: 'pulse-health' };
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
   * Names the state of a limit bar.
   *
   * @param {number} pct - used percentage, 0..100
   * @returns {''|'warm'|'hot'} '' under 50%, 'warm' (amber) from 50%, 'hot' (red) from 80%
   * @example
   * level(64); // 'warm'
   */
  function level(pct) {
    return pct >= HOT ? 'hot' : pct >= WARM ? 'warm' : '';
  }

  /**
   * Returns one source's raw state, with or without a value.
   *
   * @param {string} name - burn, limits or health
   * @returns {?{value: ?Object, at: ?number, stale: boolean, error: ?string}} the state, null when absent
   */
  function stateOf(name) {
    return view.snapshot && view.snapshot.sources ? view.snapshot.sources[name] || null : null;
  }

  /**
   * Returns one source's state when it carries a value.
   *
   * @param {string} name - burn, limits or health
   * @returns {?{value: Object, stale: boolean}} the state, null while starting, failed or absent
   */
  function source(name) {
    const s = stateOf(name);
    return s && s.value ? s : null;
  }

  /**
   * Finds the oldest update time among the sources that count as old: every source with a value
   * while airhub is offline, only the stale ones while it is online.
   *
   * @param {boolean} [all] - true takes every source with a time, stale or not
   * @returns {?number} epoch ms on this machine's clock (skew removed); null when none has a time
   */
  function oldestAt(all = false) {
    const times = Object.keys(SOURCE_LABEL).map(stateOf)
      .filter(/** @param {?{at: ?number, stale: boolean}} s - one state @returns {boolean} kept when it counts */ (s) => !!s && typeof s.at === 'number' && (all || !view.online || s.stale))
      .map(/** @param {{at: number}} s - one state @returns {number} its time */ (s) => s.at - view.skew);
    return times.length ? Math.min(...times) : null;
  }

  /**
   * Returns a source's error when it failed without a value, as an element for its row.
   *
   * @param {string} name - burn, limits or health
   * @returns {?HTMLElement} the error text marked as an error; null when the source has a value or no error
   */
  function errorOf(name) {
    const s = stateOf(name);
    return s && !s.value && s.error ? h('span', { class: 'error', title: s.error }, s.error) : null;
  }

  /**
   * Fills one limit row: label, percent, reset countdown (or the source's error) and the bar.
   *
   * @param {HTMLElement} el - the row (#pulse-five or #pulse-seven)
   * @param {string} label - "5h" or "7d"
   * @param {?{used_percentage: number, resets_at: number}} win - the window, null when unknown
   * @param {boolean} stale - whether the limits source is stale
   * @param {?HTMLElement} [error] - the limits source's error, shown in place of the countdown
   * @returns {void}
   */
  function renderLimit(el, label, win, stale, error = null) {
    const pct = win ? Math.max(0, Math.min(100, win.used_percentage)) : 0;
    const resetIn = win ? countdown(win.resets_at * 1000 - (Date.now() + view.skew)) : '';
    const fill = h('div', { class: 'pulse-fill' });
    fill.style.width = `${Math.round(pct)}%`;
    const lvl = win ? level(pct) : '';
    el.className = 'pulse-limit' + (lvl ? ` ${lvl}` : '') + (stale ? ' stale' : '');
    el.replaceChildren(
      h('div', { class: 'pulse-limit-top' },
        h('span', { class: 'pulse-label' }, label),
        h('span', { class: 'pulse-pct' }, win ? `${Math.round(win.used_percentage)}%` : DASH),
        h('span', { class: 'spacer' }),
        error || h('span', { class: 'pulse-reset' }, win ? `resets in ${resetIn}` : '')),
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
    if (!s) { el.replaceChildren(h('span', { class: 'pulse-score' }, DASH), h('span', { class: 'pulse-label' }, 'health'), errorOf('health')); return; }
    const top = s.value.detractors.reduce(
      /** @param {?{points: number}} a - heaviest so far @param {{points: number}} d - next @returns {?{points: number}} the heavier */
      (a, d) => (!a || d.points > a.points ? d : a), null);
    el.replaceChildren(
      h('span', { class: 'pulse-score' }, String(Math.round(s.value.score))),
      h('span', { class: 'pulse-label' }, 'health'),
      top ? h('span', { class: 'pulse-detractor', title: top.fix ? `Fix: ${top.fix}` : null }, `−${top.points} ${top.reason}`) : null);
  }

  /**
   * Lists the sources that report an error, as "spend: rate limited" lines.
   *
   * @returns {string[]} one line per failed source; empty when none failed
   */
  function errors() {
    return Object.keys(SOURCE_LABEL).map(/** @param {string} n - a source name @returns {string} its error line, '' without one */ (n) => {
      const s = stateOf(n);
      return s && s.error ? `${SOURCE_LABEL[n]}: ${s.error}` : '';
    }).filter(Boolean);
  }

  /**
   * Fills the bar's status slot: "airhub offline", or how old the stalest stale data is.
   *
   * @returns {void}
   */
  function renderStatus() {
    const at = oldestAt();
    $('#pulse-status').textContent = !view.online ? 'airhub offline' : at !== null ? `updated ${HUD.widgets.ago(at)}` : '';
  }

  /**
   * Shows or hides each row from the sheet's row settings.
   *
   * @returns {void}
   */
  function applyRows() {
    for (const [key, id] of Object.entries(ROWS)) { const el = $(`#${id}`); if (el) el.classList.toggle('hidden', HUD.props[key] === false); }
  }

  /**
   * Tints the HUD accent from the 5-hour bar while the sheet's tint is on: amber from 50%, red
   * from 80%; under 50%, or with the tint off, the user's own accent (main.js) shows. The tint
   * sits on <body>, so it overrides the root accent without touching it.
   *
   * @returns {void}
   */
  function applyTint() {
    const limits = source('limits');
    const win = limits ? limits.value.five_hour : null;
    const lvl = HUD.props.pulse_accent === true && view.online && win ? level(win.used_percentage) : '';
    const body = document.body.style;
    if (!lvl) { body.removeProperty('--accent'); body.removeProperty('--accent-rgb'); return; }
    const rgb = getComputedStyle(document.documentElement).getPropertyValue(lvl === 'hot' ? '--pulse-hot-rgb' : '--pulse-warm-rgb').trim();
    body.setProperty('--accent-rgb', rgb);
    body.setProperty('--accent', `rgb(${rgb})`);
  }

  /**
   * Renders the whole panel from the latest view.
   *
   * @returns {void}
   */
  function render() {
    const burn = source('burn');
    $('#pulse-today').textContent = burn ? usd(burn.value.todayUsd) : DASH;
    $('#pulse-rate').replaceChildren(errorOf('burn') || (burn && typeof burn.value.ratePerHour === 'number' ? `${usd(burn.value.ratePerHour)}/h` : ''));
    $('#pulse-spend').classList.toggle('stale', !!(burn && burn.stale));
    const limits = source('limits');
    // the limits error shows once, on the first limit row that is showing
    const limitsError = errorOf('limits');
    const fiveShows = HUD.props.pulse_show_five !== false;
    renderLimit($('#pulse-five'), '5h', limits ? limits.value.five_hour : null, !!(limits && limits.stale), fiveShows ? limitsError : null);
    renderLimit($('#pulse-seven'), '7d', limits ? limits.value.seven_day : null, !!(limits && limits.stale), fiveShows ? null : limitsError);
    renderHealth(source('health'));
    renderStatus();
    applyRows();
    applyTint();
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

  /**
   * Describes the airhub feed for the sheet's status line: reachable or not, and how old the data is.
   *
   * @returns {{state: 'ok'|'warn', text: string}} warn while airhub is offline or a source failed
   */
  function status() {
    const at = oldestAt(true);
    const age = at !== null ? HUD.widgets.ago(at) : '';
    if (!view.online) return { state: 'warn', text: `airhub offline: spend, limits and health are not updating${age ? `; last update ${age}` : '; no data yet'}` };
    const errs = errors();
    if (errs.length) return { state: 'warn', text: `Live from airhub; ${errs.join('; ')}` };
    return { state: 'ok', text: `Live from airhub${age ? `, updated ${age}` : ''}` };
  }

  // the settings sheet (widgets.js): the airhub status line, which rows show, and the accent tint
  HUD.widgets.register('pulse', {
    title: 'Pulse',
    settings: [
      { key: 'pulse_show_spend', text: 'Show spend and burn rate', type: 'bool', value: true },
      { key: 'pulse_show_five', text: 'Show the 5-hour limit', type: 'bool', value: true },
      { key: 'pulse_show_seven', text: 'Show the 7-day limit', type: 'bool', value: true },
      { key: 'pulse_show_health', text: 'Show health', type: 'bool', value: true },
      { key: 'pulse_accent', text: 'Tint the HUD accent amber, then red, as the 5-hour limit fills', type: 'bool', value: false },
    ],
    status,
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
    HUD.onProps(/** @param {Record<string, unknown>} p - the props @param {string[]} changed - keys that moved @returns {void} */ (p, changed) => {
      if (changed.some(/** @param {string} k - a key @returns {boolean} true for a pulse setting */ (k) => k in ROWS || k === 'pulse_accent')) render();
    });
    setInterval(render, 30000); // reset countdowns and ages tick in minutes
    render();
  }

  return { start, level };
})();
