HUD.notifications = (function () {
  const { $, h } = HUD;
  let items = [];
  let clearedAt = 0;
  const seen = new Set();
  let firstRender = true;
  let selId = null; // keyboard-selected notification, only while the widget has the keyboard
  // collapsed/expanded and "seen up to" live in the companion's ui store (HUD.ui) so they survive
  // reloads. the widget defaults to collapsed (a grey bell) until the saved state says otherwise.
  let expanded = false;
  let seenAt = 0; // newest notification time the user has had the panel open for

  // the bell's dot: anything shown that arrived after the panel was last open
  function syncIcon() {
    const unseen = shown().filter((n) => n.time > seenAt).length;
    const icon = $('#notif-icon');
    icon.classList.toggle('unread', unseen > 0);
    icon.title = unseen ? `${unseen} new notification${unseen === 1 ? '' : 's'}` : 'Notifications';
  }

  // while the panel is open everything in it counts as seen. HUD.ui.set skips unchanged values,
  // so calling this on every render doesn't spam the store.
  function markSeen() {
    if (!expanded) return;
    const newest = shown().reduce((t, n) => Math.max(t, n.time), 0);
    if (newest > seenAt) { seenAt = newest; HUD.ui.set('notifSeenAt', seenAt); }
  }

  /**
   * Opens the panel or collapses it to the bell.
   *
   * @param {boolean} on - true opens the panel
   * @param {boolean} [save] - false when the state came from the store (nothing to save back)
   * @returns {void}
   */
  function setExpanded(on, save = true) {
    expanded = on;
    $('#w-notifications').classList.toggle('collapsed', !on);
    if (save) HUD.ui.set('notifOpen', on);
    if (!on && HUD.input.active() && HUD.input.active().el === $('#w-notifications')) HUD.input.blur();
    markSeen();
    syncIcon();
  }

  /**
   * Reads the sheet's mute list: app names, compared without case.
   *
   * @returns {Set<string>} lower-case app names; empty when nothing is muted
   */
  function muted() {
    return new Set(String(HUD.props.notif_mute || '').split(',').map(/** @param {string} s - one name @returns {string} it, trimmed and lower case */ (s) => s.trim().toLowerCase()).filter(Boolean));
  }

  /**
   * Mutes or unmutes one app through the sheet's mute list.
   *
   * @param {string} app - the app name as the list shows it
   * @param {boolean} on - true mutes it
   * @returns {void}
   */
  function setMuted(app, on) {
    const names = String(HUD.props.notif_mute || '').split(',').map(/** @param {string} s - one name @returns {string} it, trimmed */ (s) => s.trim()).filter(Boolean);
    const rest = names.filter(/** @param {string} s - one name @returns {boolean} true for another app */ (s) => s.toLowerCase() !== app.toLowerCase());
    const next = on ? [...rest, app] : rest;
    if (next.length) HUD.settings.set('notif_mute', next.join(', ')); else HUD.settings.reset('notif_mute');
  }

  /**
   * Fills the sheet's own area: one mute toggle per app in the list.
   *
   * @param {HTMLElement} el - the sheet's custom area
   * @returns {void}
   */
  function renderSheet(el) {
    const apps = [...new Set(items.map(/** @param {{app: string}} n - one notification @returns {string} its app */ (n) => n.app).filter(Boolean))].sort();
    if (!apps.length) { el.replaceChildren(); return; }
    const off = muted();
    el.replaceChildren(h('div', { class: 'settings-recent' },
      h('span', { class: 'settings-recent-label' }, 'Mute'),
      ...apps.map(/** @param {string} app - one app @returns {HTMLElement} its toggle */ (app) => h('button', {
        class: `bar-btn settings-recent-btn no-drag${off.has(app.toLowerCase()) ? ' active' : ''}`,
        title: off.has(app.toLowerCase()) ? `${app} is muted: click to show it again` : `Hide ${app} notifications`,
        onclick: /** @returns {void} toggles the app, then redraws the toggles */ () => { setMuted(app, !muted().has(app.toLowerCase())); renderSheet(el); },
      }, app))));
  }

  /**
   * Describes the notification feed for the sheet's status line.
   *
   * @returns {{state: 'ok'|'off', text: string}} off while the companion is offline
   */
  function status() {
    if (!HUD.isConnected()) return { state: 'off', text: 'Companion offline: no new notifications until it is back' };
    const fresh = items.filter(/** @param {{time: number}} n - one notification @returns {boolean} true when not cleared */ (n) => n.time > clearedAt);
    const off = muted();
    const hidden = fresh.filter(/** @param {{app: string}} n - one notification @returns {boolean} true when its app is muted */ (n) => off.has(n.app.toLowerCase())).length;
    return { state: 'ok', text: `${shown().length} shown${hidden ? `, ${hidden} muted` : ''}; the companion reads Windows notifications every few seconds` };
  }

  // the widget menu's Minimize / Restore (widgets.js) collapses to this widget's own bell, so it
  // never gets a second round button. the sheet: a mute list and how many show
  HUD.widgets.register('notifications', {
    title: 'Notifications',
    settings: [
      { key: 'notif_mute', text: 'Muted apps (comma separated)', type: 'textinput', value: '', placeholder: 'e.g. Discord, Edge' },
      { key: 'notif_max', text: 'Most shown', type: 'slider', min: 1, max: 30, value: 30 },
    ],
    status,
    render: renderSheet,
    minimize: (on) => setExpanded(!on),
    minimized: () => !expanded,
  });

  // opens what the notification points at. only the id is sent: the companion maps it to the
  // toast's own deep link (slack, signal: the exact conversation) or, failing that, to the app,
  // so the wallpaper can never name something to launch. system toasts with nothing behind
  // them just shake.
  async function open(n, row) {
    if (row.classList.contains('opening')) return;
    row.classList.add('opening');
    const r = await HUD.request({ t: 'notif.open', id: n.id }, 20000); // first use lists start apps (~1s)
    row.classList.remove('opening');
    if (!r || !r.ok) { row.classList.add('nope'); setTimeout(() => row.classList.remove('nope'), 500); }
  }

  /**
   * Lists the notifications the panel shows: not cleared, not from a muted app, at most notif_max.
   *
   * @returns {Array<{id: string, app: string, title: string, body: string, time: number, deep: boolean}>} newest first
   */
  function shown() {
    const off = muted();
    const max = Math.max(1, Math.round(Number(HUD.props.notif_max) || 30));
    return items.filter(/** @param {{time: number, app: string}} n - one notification @returns {boolean} true when it shows */ (n) => n.time > clearedAt && !off.has(String(n.app).toLowerCase())).slice(0, max);
  }

  /**
   * Clears the list and offers Undo in a toast; Undo puts the previous clear time back.
   *
   * @returns {void}
   */
  function clearAll() {
    const prev = clearedAt;
    setClearedAt(Date.now());
    HUD.toast('Notifications cleared', { undo: /** @returns {void} brings the cleared notifications back */ () => setClearedAt(prev) });
  }

  /**
   * Sets the clear time, saves it in the companion store and redraws.
   *
   * @param {number} at - epoch ms; notifications at or before it are hidden
   * @returns {void}
   */
  function setClearedAt(at) {
    clearedAt = at;
    HUD.send({ t: 'store.set', key: 'notifClearedAt', value: clearedAt });
    render();
  }

  function select(id) {
    selId = id;
    for (const row of $('#notif-list').children) {
      const on = id != null && row.dataset.id === id;
      row.classList.toggle('sel', on);
      if (on) row.scrollIntoView({ block: 'nearest' });
    }
  }

  function ago(ms) {
    const s = Math.max(0, (Date.now() - ms) / 1000);
    if (s < 60) return 'now';
    if (s < 3600) return `${Math.floor(s / 60)}m`;
    if (s < 86400) return `${Math.floor(s / 3600)}h`;
    return new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  }

  /**
   * Draws the list, the count and the bell's dot from the notifications that show.
   *
   * @returns {void}
   */
  function render() {
    const list = $('#notif-list');
    list.textContent = '';
    const visible = shown();
    for (const n of visible) {
      const fresh = !firstRender && !seen.has(n.id);
      seen.add(n.id);
      // the tooltip says what a click can reach: the conversation when the toast carries its own
      // link (slack, signal), otherwise only the app (discord's toasts have no link at all)
      const title = n.deep ? `Open this conversation in ${n.app}` : `Open ${n.app} (this notification carries no link to its message)`;
      list.append(h('li', { class: 'notif' + (fresh ? ' fresh' : '') + (n.id === selId ? ' sel' : ''), 'data-id': n.id, title, onclick: (e) => open(n, e.currentTarget) },
        h('div', { class: 'notif-avatar' }, (n.app[0] || '?').toUpperCase()),
        h('div', { class: 'notif-main' },
          h('div', { class: 'notif-top' }, h('span', { class: 'notif-app' }, n.app), h('span', null, '· ' + ago(n.time))),
          n.title ? h('div', { class: 'notif-title' }, n.title) : null,
          n.body ? h('div', { class: 'notif-body' }, n.body) : null)));
    }
    if (!visible.length) list.append(h('li', { class: 'empty' }, 'All caught up'));
    $('#notif-count').textContent = visible.length ? String(visible.length) : '';
    if (items.length) firstRender = false;
    markSeen();
    syncIcon();
  }

  /**
   * Wires the bell, Clear, the sheet settings, the keyboard and the companion messages.
   *
   * @returns {void}
   */
  function start() {
    // the bell expands in place, the bar's minus collapses back to it (the bell also moves the
    // window when dragged; windows.js swallows the click after a drag)
    $('#notif-icon').addEventListener('click', () => setExpanded(true));
    $('#notif-collapse').addEventListener('click', () => setExpanded(false));
    $('#notif-clear').addEventListener('click', clearAll);
    HUD.onProps(/** @param {Record<string, unknown>} p - the props @param {string[]} changed - keys that moved @returns {void} */ (p, changed) => {
      if (changed.includes('notif_mute') || changed.includes('notif_max')) render();
    });
    // keyboard: ctrl+` reaches the widget, up/down pick a notification, pgup/pgdn page the
    // list, enter opens it
    HUD.input.register({
      el: $('#w-notifications'),
      // ctrl+` landing on the collapsed bell means the user wants the list: open it
      onFocus: () => { if (!expanded) setExpanded(true); const v = shown(); select(v.some((n) => n.id === selId) ? selId : v[0] ? v[0].id : null); },
      onBlur: () => select(null),
      onKey,
    });
    function onKey(k) {
      const v = shown();
      const i = v.findIndex((n) => n.id === selId);
      if (k.vk === 27) { HUD.input.blur(); return; }
      if (!expanded) return; // collapsed: nothing to pick
      if (!v.length) return;
      if (k.vk === 38 || k.vk === 40) select(v[Math.max(0, Math.min(v.length - 1, i + (k.vk === 38 ? -1 : 1)))].id);
      else if (k.vk === 33 || k.vk === 34) pageBy(k.vk === 33 ? -1 : 1);
      else if (k.vk === 36) select(v[0].id);
      else if (k.vk === 35) select(v[v.length - 1].id);
      else if (k.vk === 13 && i >= 0) open(v[i], $('#notif-list').children[i]);
    }
    // pgup/pgdn: scroll the list a page and keep the selection at the same height on screen,
    // the way a file list pages. at either end nothing scrolls, so the selection jumps to the
    // first or last row instead
    function pageBy(dir) {
      const list = $('#notif-list');
      const rows = [...list.children].filter((r) => r.dataset.id);
      if (!rows.length) return;
      const top = () => list.getBoundingClientRect().top;
      const cur = rows.find((r) => r.dataset.id === selId);
      const at = cur ? cur.getBoundingClientRect().top - top() : 0;
      const before = list.scrollTop;
      list.scrollTop += dir * list.clientHeight;
      if (list.scrollTop === before) { select((dir < 0 ? rows[0] : rows[rows.length - 1]).dataset.id); return; }
      const near = rows.reduce((a, r) => (Math.abs(r.getBoundingClientRect().top - top() - at) < Math.abs(a.getBoundingClientRect().top - top() - at) ? r : a));
      select(near.dataset.id);
    }
    // native (browser) path for the same keys
    $('#w-notifications').tabIndex = -1;
    $('#w-notifications').addEventListener('mousedown', () => $('#w-notifications').focus({ preventScroll: true }));
    $('#w-notifications').addEventListener('keydown', (e) => {
      if (![13, 27, 33, 34, 35, 36, 38, 40].includes(e.keyCode)) return;
      e.preventDefault();
      onKey({ vk: e.keyCode });
    });

    HUD.on('state', (m) => {
      items = m.notifs || []; clearedAt = m.notifClearedAt || 0;
      seenAt = Number(HUD.ui.get('notifSeenAt')) || 0; // core.js loads HUD.ui before this handler runs
      setExpanded(HUD.ui.get('notifOpen') === true, false);
      render();
    });
    HUD.on('notifs', (m) => { items = m.items; render(); });
    HUD.on('store', (m) => { if (m.key === 'notifClearedAt') { clearedAt = m.value; render(); } });
    setInterval(render, 60000); // refresh relative times
    render();
  }
  return { start };
})();
