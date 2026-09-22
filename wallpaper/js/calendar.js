HUD.calendar = (function () {
  const { $, h } = HUD;
  let events = [];
  let configured = true;
  let view = new Date(); view.setDate(1);
  let selected = null; // null = "upcoming" agenda

  const dayKey = (d) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
  const sameDay = (a, b) => dayKey(a) === dayKey(b);
  const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const fmtTime = (ms) => new Date(ms).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });

  function eventsOn(day) {
    const s = startOfDay(day).getTime(), e = s + 86400000;
    return events.filter((ev) => ev.start < e && ev.end > s);
  }

  function renderGrid() {
    const grid = $('#cal-grid');
    grid.textContent = '';
    $('#cal-title').textContent = view.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
    const first = new Date(view);
    const monday = (first.getDay() + 6) % 7; // weeks start Monday
    for (const d of ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su']) grid.append(h('div', { class: 'cal-dow' }, d));

    const busy = new Set();
    for (const ev of events) {
      for (let t = startOfDay(new Date(ev.start)).getTime(); t < ev.end; t += 86400000) busy.add(dayKey(new Date(t)));
    }
    const today = new Date();
    const cursor = new Date(first); cursor.setDate(1 - monday);
    for (let i = 0; i < 42; i++) {
      const d = new Date(cursor);
      const cls = ['cal-day'];
      if (d.getMonth() !== view.getMonth()) cls.push('other');
      if (sameDay(d, today)) cls.push('today');
      if (selected && sameDay(d, selected)) cls.push('selected');
      if (busy.has(dayKey(d))) cls.push('has-events');
      grid.append(h('button', {
        class: cls.join(' '),
        onclick: () => { selected = selected && sameDay(selected, d) ? null : d; render(); },
      }, String(d.getDate())));
      cursor.setDate(cursor.getDate() + 1);
    }
  }

  // a meeting with a google meet link (google's feed carries it) is a clickable row with a
  // "meet" tag; the click asks the companion to open the call by event id (the wallpaper never
  // names a url). a refused or unanswered request shakes the row instead of failing silently
  async function join(row, ev) {
    if (row.classList.contains('opening')) return;
    row.classList.add('opening');
    const r = await HUD.request({ t: 'cal.open', id: ev.id }, 5000);
    row.classList.remove('opening');
    if (!r || !r.ok) { row.classList.add('nope'); setTimeout(() => row.classList.remove('nope'), 500); }
  }

  function agendaItem(ev, now) {
    const cls = ['agenda-item'];
    if (ev.end < now) cls.push('past'); else if (ev.start <= now) cls.push('now');
    if (ev.meet) cls.push('meet', 'no-drag');
    const attrs = { class: cls.join(' ') };
    if (ev.meet) { attrs.title = 'Join Google Meet'; attrs.onclick = () => join(row, ev); }
    const row = h('div', attrs,
      h('span', { class: 'agenda-time' }, ev.allDay ? 'All day' : fmtTime(ev.start)),
      h('span', { class: 'agenda-title' }, ev.title,
        ev.meet ? h('span', { class: 'agenda-meet' }, 'Meet') : null,
        // google puts the meet link in the location too; the tag already says it, so hide that
        ev.location && ev.location !== ev.meet ? h('span', { class: 'agenda-loc' }, ev.location) : null));
    return row;
  }

  function renderAgenda() {
    const box = $('#cal-agenda');
    const st = box.scrollTop; // re-rendered every minute: keep the reader's place
    box.textContent = '';
    renderAgendaItems(box);
    box.scrollTop = st;
  }

  function renderAgendaItems(box) {
    const now = Date.now();
    if (!configured) {
      box.append(h('div', { class: 'empty' }, 'Add your calendar\'s ICS link to companion/config.json → calendar.icsUrls to see events here.'));
      return;
    }
    if (selected) {
      box.append(h('div', { class: 'agenda-day' }, selected.toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' })));
      const list = eventsOn(selected);
      if (!list.length) box.append(h('div', { class: 'empty' }, 'No events'));
      list.forEach((ev) => box.append(agendaItem(ev, now)));
      return;
    }
    // Upcoming: today + next 6 days.
    let any = false;
    for (let i = 0; i < 7; i++) {
      const d = startOfDay(new Date()); d.setDate(d.getDate() + i);
      const list = eventsOn(d).filter((ev) => i > 0 || ev.end > now - 3600000);
      if (!list.length) continue;
      any = true;
      const label = i === 0 ? 'Today' : i === 1 ? 'Tomorrow' : d.toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' });
      box.append(h('div', { class: 'agenda-day' }, label));
      list.forEach((ev) => box.append(agendaItem(ev, now)));
    }
    if (!any) box.append(h('div', { class: 'empty' }, 'Nothing scheduled this week'));
  }

  function render() { renderGrid(); renderAgenda(); }
  function goToday() { view = new Date(); view.setDate(1); selected = null; render(); $('#cal-agenda').scrollTop = 0; }
  function shiftMonth(dir) { view.setMonth(view.getMonth() + dir); render(); }

  function start() {
    $('#w-calendar').addEventListener('click', (e) => {
      const dir = e.target.closest('[data-cal]')?.dataset.cal;
      if (dir === 'today') goToday();
      else if (dir) shiftMonth(dir === 'next' ? 1 : -1);
    });
    // keyboard: ctrl+` reaches the widget; ↑↓ and pgup/pgdn scroll the agenda, ←→ change the
    // month, home jumps to today, end to the bottom of the agenda, esc releases the keyboard
    const agenda = $('#cal-agenda');
    const KEYS = [27, 33, 34, 35, 36, 37, 38, 39, 40];
    function onKey(k) {
      if (!KEYS.includes(k.vk) || k.ctrl || k.alt) return false;
      const line = parseFloat(getComputedStyle(agenda).fontSize) * 1.8 || 24; // about one agenda row
      switch (k.vk) {
        case 27: HUD.input.blur(); break;
        case 38: agenda.scrollTop -= line; break;
        case 40: agenda.scrollTop += line; break;
        case 33: agenda.scrollTop -= agenda.clientHeight; break;
        case 34: agenda.scrollTop += agenda.clientHeight; break;
        case 37: shiftMonth(-1); break;
        case 39: shiftMonth(1); break;
        case 36: goToday(); break;
        case 35: agenda.scrollTop = agenda.scrollHeight; break;
      }
      return true;
    }
    HUD.input.register({ el: $('#w-calendar'), onKey });
    // native (browser) path for the same keys
    $('#w-calendar').tabIndex = -1;
    $('#w-calendar').addEventListener('mousedown', () => $('#w-calendar').focus({ preventScroll: true }));
    $('#w-calendar').addEventListener('keydown', (e) => {
      if (onKey({ vk: e.keyCode, ctrl: e.ctrlKey, alt: e.altKey })) e.preventDefault();
    });
    HUD.on('state', (m) => { events = m.events; configured = m.calendarConfigured; render(); });
    HUD.on('events', (m) => { events = m.events; render(); });
    // calendars were added/removed in config.json while running (applied without a restart)
    HUD.on('calendar.configured', (m) => { configured = m.on; render(); });
    // Keep "now"/"past" styling and the month fresh across midnight.
    setInterval(() => {
      const today = new Date();
      if (!selected && view.getMonth() !== today.getMonth() && today.getDate() === 1) { view = new Date(today); view.setDate(1); }
      render();
    }, 60000);
    render();
  }
  return { start };
})();
