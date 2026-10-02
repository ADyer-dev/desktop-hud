/*
 * Waiting-on-you widget (issue #10): how many airhub decisions wait on Luke, the oldest one's
 * question (2 lines at most) with its recommendation, and the next 2 titles small. The companion
 * polls airhub every 5 minutes (companion/src/decide.js), validates the answer and sends it here
 * as { online, count, items }: in the hello state (m.decide) and on every change (t: 'decide').
 * A click on the body opens the airhub decide page; the companion owns that url.
 */
HUD.decide = (function () {
  const { $, h } = HUD;
  /** @type {{online: boolean, count: number, items: Array<{repo: string, number: ?number, title: string, question: string, recommendation: string, kind: string, createdAt: ?number}>}} */
  let view = { online: false, count: 0, items: [] };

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
    $('#decide-count').textContent = String(view.count);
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
    $('#decide-next').replaceChildren(...rest.slice(0, 2).map(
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
    view = { online: v.online === true, count: Math.max(0, Math.round(v.count)), items: cleanItems(v.items) };
    render();
  }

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
    setInterval(render, 60000); // the age ticks in minutes at most
    render();
  }

  return { start };
})();
