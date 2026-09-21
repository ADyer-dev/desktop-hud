HUD.notifications = (function () {
  const { $, h } = HUD;
  let items = [];
  let clearedAt = 0;
  const seen = new Set();
  let firstRender = true;

  function color(name) {
    let hash = 0;
    for (const c of name) hash = (hash * 31 + c.charCodeAt(0)) | 0;
    return `hsl(${Math.abs(hash) % 360} 70% 72%)`;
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
      list.append(h('li', { class: 'notif' + (fresh ? ' fresh' : '') },
        h('div', { class: 'notif-avatar', style: `background:${color(n.app)}` }, (n.app[0] || '?').toUpperCase()),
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
    HUD.on('state', (m) => { items = m.notifs || []; clearedAt = m.notifClearedAt || 0; render(); });
    HUD.on('notifs', (m) => { items = m.items; render(); });
    HUD.on('store', (m) => { if (m.key === 'notifClearedAt') { clearedAt = m.value; render(); } });
    setInterval(render, 60000); // refresh relative times
    render();
  }
  return { start };
})();
