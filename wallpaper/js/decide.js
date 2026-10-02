/*
 * Waiting-on-you widget (issue #10): how many airhub decisions wait on Luke, the oldest one's
 * question (2 lines at most) with its recommendation, and the next 2 titles small. The companion
 * polls airhub every 5 minutes (companion/src/decide.js), validates the answer and sends it here
 * as { online, count, items, checkedAt }: in the hello state (m.decide) and on every answer
 * (t: 'decide'). A click on the body opens the airhub decide page; the companion owns that url.
 *
 * While airhub is offline the count shows a dash, never a zero (issue #19). The sheet (issue #15)
 * sets the refresh pace (the companion reads decide_refresh_minutes from the settings store) and
 * how many next titles show.
 */
HUD.decide = (function () {
  const { $, h } = HUD;
  const DASH = '–';
  /** @type {{online: boolean, count: number, items: Array<{repo: string, number: ?number, title: string, question: string, recommendation: string, kind: string, createdAt: ?number}>, checkedAt: ?number}} */
  let view = { online: false, count: 0, items: [], checkedAt: null };

  /**
   * Formats how long an item has waited, coarse enough to read at a glance.
   *
   * @param {?number} at - when the item was created, epoch ms; null when unknown
   * @returns {string} "", "now", "40m", "5h" or "22d"
   */
  function age(at) {
    if (typeof at !== 'number') return '';
    const m = Math.floor((Date.now() - at) / 60000);
    if (m < 1) return 'now';
    if (m < 60) return `${m}m`;
    if (m < 1440) return `${Math.floor(m / 60)}h`;
    return `${Math.floor(m / 1440)}d`;
  }

  /**
   * Renders the whole panel from the latest view.
   *
   * @returns {void}
   */
  function render() {
    const [oldest, ...rest] = view.items;
    $('#decide-count').textContent = view.online ? String(view.count) : DASH;
    $('#decide-status').textContent = view.online ? '' : 'airhub offline';
    $('#decide-body').classList.toggle('offline', !view.online);
    const meta = $('#decide-meta'), question = $('#decide-question'), rec = $('#decide-rec');
    if (!oldest) {
      meta.replaceChildren();
      question.replaceChildren(h('span', { class: 'empty' }, view.online ? 'Nothing waiting' : ''));
      rec.classList.add('hidden');
      $('#decide-next').replaceChildren();
      return;
    }
    const waited = age(oldest.createdAt);
    const where = oldest.repo ? `${oldest.repo}${oldest.number !== null ? ' #' + oldest.number : ''}` : '';
    meta.replaceChildren(
      h('span', { class: 'pulse-label' }, 'oldest'),
      waited ? h('span', { class: 'decide-age' }, waited) : null,
      h('span', { class: 'decide-where' }, where));
    question.textContent = oldest.question;
    question.title = oldest.title;
    rec.classList.toggle('hidden', !oldest.recommendation);
    rec.replaceChildren(h('span', { class: 'pulse-label' }, 'rec'), h('span', { class: 'decide-rec-text' }, oldest.recommendation));
    const titles = Math.max(0, Math.round(Number(HUD.props.decide_titles) || 0));
    $('#decide-next').replaceChildren(...rest.slice(0, titles).map(
      /** @param {{title: string}} d - one of the next items @returns {HTMLElement} its row */
      (d) => h('li', { title: d.title }, d.title)));
  }

  /**
   * Keeps the items that carry the fields render reads.
   *
   * @param {unknown[]} items - the items from the companion
   * @returns {Array<Object>} the well-formed ones
   */
  function cleanItems(items) {
    return items.filter(
      /** @param {unknown} d - one item @returns {boolean} true when it has a title and question */
      (d) => !!d && typeof d === 'object' && typeof d.title === 'string' && typeof d.question === 'string')
      .map(
        /** @param {Object} d - one item @returns {Object} the item with its optional fields defaulted */
        (d) => ({ ...d, recommendation: typeof d.recommendation === 'string' ? d.recommendation : '', repo: typeof d.repo === 'string' ? d.repo : '', number: typeof d.number === 'number' ? d.number : null }));
  }

  /**
   * Takes a view from the companion, ignoring anything that is not one.
   *
   * @param {unknown} v - { online, count, items } from the state or a decide message
   * @returns {void}
   */
  function update(v) {
    if (!v || typeof v !== 'object' || typeof v.count !== 'number' || !Number.isFinite(v.count) || !Array.isArray(v.items)) return;
    const checkedAt = typeof v.checkedAt === 'number' && Number.isFinite(v.checkedAt) ? v.checkedAt : null;
    view = { online: v.online === true, count: Math.max(0, Math.round(v.count)), items: cleanItems(v.items), checkedAt };
    render();
  }

  /**
   * Describes the airhub poll for the sheet's status line: reachable or not, the count and the last check.
   *
   * @returns {{state: 'ok'|'warn', text: string}} warn while airhub is offline
   */
  function status() {
    const checked = HUD.widgets.ago(view.checkedAt);
    const pace = `refreshes every ${Number(HUD.props.decide_refresh_minutes) || 5} min`;
    if (!view.online) return { state: 'warn', text: `airhub offline: ${checked ? `last answer ${checked}` : 'no answer yet'}; ${pace}` };
    return { state: 'ok', text: `${view.count} waiting${checked ? `, checked ${checked}` : ''}; ${pace}` };
  }

  // the settings sheet (widgets.js): airhub status, the refresh pace and how many titles show
  HUD.widgets.register('decide', {
    title: 'Waiting on you',
    settings: [
      { key: 'decide_refresh_minutes', text: 'Refresh every (minutes)', type: 'slider', min: 1, max: 60, value: 5, unit: ' min' },
      { key: 'decide_titles', text: 'Next titles to show', type: 'slider', min: 0, max: 5, value: 2 },
    ],
    status,
  });

  /**
   * Asks the companion to open the airhub decide page; the body shakes when it cannot.
   *
   * @returns {Promise<void>} settles once the companion answered or the request timed out
   */
  async function open() {
    const body = $('#decide-body');
    const r = await HUD.request({ t: 'decide.open' }, 5000);
    if (!r || !r.ok) { body.classList.add('nope'); setTimeout(/** @returns {void} */ () => body.classList.remove('nope'), 500); }
  }

  /**
   * Wires the click-through and the companion messages, and keeps the age current.
   *
   * @returns {void}
   */
  function start() {
    $('#decide-body').addEventListener('click', open);
    HUD.on('state', /** @param {{decide?: unknown}} m - the hello state @returns {void} */ (m) => update(m.decide));
    HUD.on('decide', update);
    HUD.onProps(/** @param {Record<string, unknown>} p - the props @param {string[]} changed - keys that moved @returns {void} */ (p, changed) => { if (changed.includes('decide_titles')) render(); });
    setInterval(render, 60000); // the age ticks in minutes at most
    render();
  }

  return { start };
})();
