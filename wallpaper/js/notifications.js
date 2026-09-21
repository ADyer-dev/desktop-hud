HUD.notifications = (function () {
  const { $, h } = HUD;
  let items = [];
  let clearedAt = 0;
  const seen = new Set();
  let firstRender = true;
  let selId = null; // keyboard-selected notification, only while the widget has the keyboard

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

  const shown = () => items.filter((n) => n.time > clearedAt);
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

  function render() {
    const list = $('#notif-list');
    list.textContent = '';
    const visible = items.filter((n) => n.time > clearedAt);
    for (const n of visible) {
      const fresh = !firstRender && !seen.has(n.id);
      seen.add(n.id);
      list.append(h('li', { class: 'notif' + (fresh ? ' fresh' : '') + (n.id === selId ? ' sel' : ''), 'data-id': n.id, title: `Open ${n.app}`, onclick: (e) => open(n, e.currentTarget) },
        h('div', { class: 'notif-avatar' }, (n.app[0] || '?').toUpperCase()),
        h('div', { class: 'notif-main' },
          h('div', { class: 'notif-top' }, h('span', { class: 'notif-app' }, n.app), h('span', null, '· ' + ago(n.time))),
          n.title ? h('div', { class: 'notif-title' }, n.title) : null,
          n.body ? h('div', { class: 'notif-body' }, n.body) : null)));
    }
    if (!visible.length) list.append(h('li', { class: 'empty' }, 'All caught up'));
    $('#notif-count').textContent = visible.length ? String(visible.length) : '';
    if (items.length) firstRender = false;
  }

  function start() {
    $('#notif-clear').addEventListener('click', () => {
      clearedAt = Date.now();
      HUD.send({ t: 'store.set', key: 'notifClearedAt', value: clearedAt });
      render();
    });
    // keyboard: ctrl+` reaches the widget, up/down pick a notification, enter opens it
    HUD.input.register({
      el: $('#w-notifications'),
      onFocus: () => { const v = shown(); select(v.some((n) => n.id === selId) ? selId : v[0] ? v[0].id : null); },
      onBlur: () => select(null),
      onKey,
    });
    function onKey(k) {
      const v = shown();
      const i = v.findIndex((n) => n.id === selId);
      if (k.vk === 27) { HUD.input.blur(); return; }
      if (!v.length) return;
      if (k.vk === 38 || k.vk === 40) select(v[Math.max(0, Math.min(v.length - 1, i + (k.vk === 38 ? -1 : 1)))].id);
      else if (k.vk === 36) select(v[0].id);
      else if (k.vk === 35) select(v[v.length - 1].id);
      else if (k.vk === 13 && i >= 0) open(v[i], $('#notif-list').children[i]);
    }
    // native (browser) path for the same keys
    $('#w-notifications').tabIndex = -1;
    $('#w-notifications').addEventListener('mousedown', () => $('#w-notifications').focus({ preventScroll: true }));
    $('#w-notifications').addEventListener('keydown', (e) => {
      if (![13, 27, 35, 36, 38, 40].includes(e.keyCode)) return;
      e.preventDefault();
      onKey({ vk: e.keyCode });
    });

    HUD.on('state', (m) => { items = m.notifs || []; clearedAt = m.notifClearedAt || 0; render(); });
    HUD.on('notifs', (m) => { items = m.items; render(); });
    HUD.on('store', (m) => { if (m.key === 'notifClearedAt') { clearedAt = m.value; render(); } });
    setInterval(render, 60000); // refresh relative times
    render();
  }
  return { start };
})();
