HUD.calendar = (function () {
  const { $, h } = HUD;
  let events = [];
  let configured = true;
  /** @type {{total: number, enabled: number, lastSync: number, syncing: boolean, errors: Array<{id: string, name: string, error: string}>}|null} the companion's calendar status */
  let calStatus = null;
  const COLOR_RE = /^#[0-9a-fA-F]{6}$/;

  /**
   * Returns an event's calendar color when it is a plain #rrggbb.
   *
   * @param {{color?: unknown}} ev - an event from the companion
   * @returns {string} the color; '' when the event has none
   */
  const colorOf = (ev) => (typeof ev.color === 'string' && COLOR_RE.test(ev.color) ? ev.color : '');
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

    const busy = new Map(); // day -> the color of its first event's calendar ('' = none)
    for (const ev of events) {
      for (let t = startOfDay(new Date(ev.start)).getTime(); t < ev.end; t += 86400000) {
        const k = dayKey(new Date(t));
        if (!busy.has(k)) busy.set(k, colorOf(ev));
      }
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
        style: busy.get(dayKey(d)) ? `--cal-color: ${busy.get(dayKey(d))}` : null,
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
    const color = colorOf(ev);
    if (color) cls.push('colored');
    const attrs = { class: cls.join(' '), style: color ? `--cal-color: ${color}` : null };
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
      box.append(h('div', { class: 'empty' }, 'No calendars yet. Right-click here, then Settings…, to add one.'));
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
    HUD.on('state', (m) => { events = m.events; configured = m.calendarConfigured; calStatus = m.calendarStatus || null; render(); });
    HUD.on('events', (m) => { events = m.events; render(); });
    // calendars were added/removed in config.json while running (applied without a restart)
    HUD.on('calendar.configured', (m) => { configured = m.on; render(); });
    HUD.on('calendar.status', /** @param {{status: object}} m - the new status @returns {void} */ (m) => { calStatus = m.status || null; });
    // Keep "now"/"past" styling and the month fresh across midnight.
    setInterval(() => {
      const today = new Date();
      if (!selected && view.getMonth() !== today.getMonth() && today.getDate() === 1) { view = new Date(today); view.setDate(1); }
      render();
    }, 60000);
    render();
  }

  // ---------------------------------------------------------------- status line (settings sheet)

  /**
   * Counts calendars in words.
   *
   * @param {number} n - how many
   * @returns {string} '1 calendar', '3 calendars'
   */
  const calendars = (n) => `${n} calendar${n === 1 ? '' : 's'}`;

  /**
   * Says how long ago something happened, in the short form the status line uses.
   *
   * @param {number} ms - elapsed milliseconds
   * @returns {string} 'just now', '3m ago', '2h ago' or '4d ago'
   */
  function ago(ms) {
    const m = Math.floor(Math.max(0, ms) / 60000);
    if (m < 1) return 'just now';
    if (m < 60) return `${m}m ago`;
    const hrs = Math.floor(m / 60);
    return hrs < 24 ? `${hrs}h ago` : `${Math.floor(hrs / 24)}d ago`;
  }

  /**
   * Builds the sheet's status line: how many calendars synced and when, or the first error.
   *
   * @returns {{state: 'ok'|'warn'|'off', text: string}} the status
   * @example
   * statusLine(); // { state: 'ok', text: '2 calendars, last sync 3m ago' }
   */
  function statusLine() {
    if (!HUD.isConnected()) return { state: 'off', text: 'Companion offline: start it with start-companion.vbs' };
    const st = calStatus;
    if (!st) return { state: 'warn', text: 'The running companion predates calendar accounts: restart it to see the sync status.' };
    if (!st.total) return { state: 'warn', text: 'No calendars yet. Add one below.' };
    if (!st.enabled) return { state: 'warn', text: `${calendars(st.total)}, all turned off. Switch one on below.` };
    const errors = Array.isArray(st.errors) ? st.errors : [];
    if (errors.length) return { state: 'warn', text: `${errors[0].name}: ${errors[0].error}${errors.length > 1 ? ` (and ${errors.length - 1} more failed)` : ''}` };
    if (!st.lastSync) return { state: 'ok', text: `${calendars(st.enabled)}, syncing…` };
    return { state: 'ok', text: `${calendars(st.enabled)}, last sync ${ago(Date.now() - st.lastSync)}` };
  }

  // ---------------------------------------------------------------- accounts (settings sheet)
  // the calendar list lives in companion/config.json (calendar.sources) behind the companion's
  // /widget-config/calendar route. a saved address never reaches this page: the route answers
  // { set: true } for it, and a save sends { set: true } back to keep it. a typed address goes
  // out once, in the save (or a Test), and its box is gone after the save.

  /**
   * @typedef {{id: string, name: string, color: string, enabled: boolean, url: {set: boolean}|string}} Account
   * @typedef {{key: string, name: string, color: string, enabled: boolean, url: string}} Draft
   */
  const PALETTE = ['#7aa2f7', '#9ece6a', '#e0af68', '#f7768e', '#bb9af7', '#7dcfff', '#ff9e64', '#c0caf5'];
  /** @type {Account[]|null} the companion's list, addresses masked; null until loaded */
  let accounts = null;
  /** @type {Set<string>} removed in the sheet, saved once the Undo toast leaves */
  const removing = new Set();
  /** @type {Draft[]} new calendars not saved yet */
  let drafts = [];
  /** @type {Map<string, string>} saved calendars whose address box is open, with the text typed so far */
  const replacing = new Map();
  /** @type {HTMLElement|null} the open sheet's own area */
  let sheetEl = null;
  let loadError = '';
  let saveChain = Promise.resolve();
  /** @type {Promise<void>} the open sheet's read of the list; a save waits for it */
  let loading = Promise.resolve();

  /**
   * Turns an account into what the companion route takes: a typed address as text, a saved one as { set: true }.
   *
   * @param {Account|Draft} s - the calendar
   * @returns {Record<string, unknown>} the wire form; a new calendar has no id (the companion gives it one)
   */
  function toWire(s) {
    const o = { name: s.name, color: s.color, enabled: s.enabled, url: typeof s.url === 'string' ? s.url : { set: true } };
    if ('id' in s && s.id) o.id = s.id;
    return o;
  }

  /**
   * Saves the calendar list: the next list is built from the latest saved one when the save's turn
   * comes, so quick edits never overwrite each other.
   *
   * @param {(list: Account[]) => Array<Account|Draft>} next - builds the list to store from a copy of the saved one
   * @param {{redraw?: boolean}} [o] - redraw: rebuild the rows afterwards (default true)
   * @returns {Promise<boolean>} true when the companion stored it
   */
  function save(next, { redraw = true } = {}) {
    const run = /** @returns {Promise<boolean>} whether it was stored */ async () => {
      await loading;
      if (!accounts) return false;
      try {
        const values = await HUD.widgets.writeConfig('calendar', { sources: next(accounts.map((a) => ({ ...a }))).map(toWire) });
        if (Array.isArray(values.sources)) accounts = values.sources;
        return true;
      } catch (e) {
        HUD.toast('Could not save the calendars', { kind: 'error', reason: e instanceof Error ? e.message : String(e) });
        return false;
      } finally {
        if (redraw) draw();
      }
    };
    const p = saveChain.then(run);
    saveChain = p.catch(/** @returns {boolean} keeps the chain alive */ () => false);
    return p;
  }

  /**
   * Reads the calendar list from the companion and draws it.
   *
   * @returns {Promise<void>} resolves once drawn
   */
  async function load() {
    loadError = '';
    try {
      const values = await HUD.widgets.readConfig('calendar');
      if (Array.isArray(values.sources)) accounts = values.sources;
      else { accounts = null; loadError = 'The running companion predates calendar accounts. Restart it (stop-companion.ps1, then start-companion.vbs).'; }
    } catch (e) {
      accounts = null;
      loadError = e instanceof Error ? e.message : String(e);
    }
    draw();
  }

  /**
   * Picks a color for a new calendar: the first palette color no calendar uses yet.
   *
   * @returns {string} a #rrggbb color
   */
  function nextColor() {
    const used = new Set([...(accounts || []), ...drafts].map((s) => s.color));
    return PALETTE.find((c) => !used.has(c)) || PALETTE[(accounts || []).length % PALETTE.length];
  }

  /**
   * Builds the address part of a row: "set" with Replace, or a box for the secret address.
   *
   * @param {{saved: Account|null, draft: Draft|null}} r - the row's calendar: a saved one or a draft
   * @returns {HTMLElement} the address line, with its Test button
   */
  function addressLine(r) {
    const { saved, draft } = r;
    const name = () => (saved ? saved.name : draft.name.trim() || 'New calendar');
    const editing = !saved || replacing.has(saved.id);
    let input = null;
    /**
     * Tests the typed address, or the saved one when nothing is typed.
     *
     * @param {MouseEvent} e - the click on Test
     * @returns {Promise<void>} resolves once the toast shows
     */
    const onTest = async (e) => {
      const typed = input ? input.value.trim() : '';
      if (!typed && !saved) { HUD.toast('Paste the secret address first', { kind: 'error', reason: 'It starts with https:// or webcal://. The help below says where to find it.' }); return; }
      await runTest(typed ? { url: typed } : { id: saved.id }, name(), /** @type {HTMLButtonElement} */ (e.currentTarget));
    };
    const testBtn = h('button', { class: 'bar-btn cal-src-test no-drag', type: 'button', title: 'Download this calendar once and count its events', onclick: onTest }, 'Test');
    if (!editing) {
      return h('div', { class: 'cal-src-addr' },
        h('span', { class: 'cal-src-label' }, 'ICS address'),
        saved.url && saved.url.set ? h('span', { class: 'cal-src-set', title: 'Saved in the companion. It is never shown here.' }, 'set') : h('span', { class: 'cal-src-unset' }, 'missing'),
        h('button', { class: 'bar-btn cal-src-replace no-drag', type: 'button', title: 'Paste a new secret address for this calendar', onclick: /** @returns {void} opens the address box */ () => { replacing.set(saved.id, ''); draw(); focusUrl(saved.id); } }, 'Replace'),
        h('span', { class: 'spacer' }),
        testBtn);
    }
    input = h('input', {
      type: 'password', class: 'hud-input settings-text cal-src-url', autocomplete: 'off', spellcheck: 'false',
      placeholder: 'Secret ICS address: https://… or webcal://…', 'aria-label': `Secret address of ${name()}`,
    });
    input.value = saved ? replacing.get(saved.id) || '' : draft.url;
    input.addEventListener('input', /** @returns {void} keeps the typed text across redraws */ () => { if (saved) replacing.set(saved.id, input.value); else draft.url = input.value; });
    /**
     * Saves the typed address: replaces a saved calendar's, or adds the draft.
     *
     * @returns {Promise<void>} resolves once saved (or refused)
     */
    const onSave = async () => {
      const url = input.value.trim();
      if (!/^(https?|webcal):\/\/\S+$/i.test(url)) { HUD.toast('That is not a calendar address', { kind: 'error', reason: 'Paste the secret address. It starts with https:// or webcal://.' }); return; }
      if (saved) {
        const ok = await save((list) => list.map((s) => (s.id === saved.id ? { ...s, url } : s)), { redraw: false });
        if (ok) replacing.delete(saved.id);
        draw();
        if (ok) HUD.toast(`${saved.name}: new address saved`);
      } else {
        const nameBox = input.closest('.cal-src') && input.closest('.cal-src').querySelector('.cal-src-name');
        if (nameBox) draft.name = nameBox.value; // the box as it reads now, typed or pasted
        const ok = await save((list) => [...list, { ...draft, name: draft.name.trim(), url }], { redraw: false });
        if (ok) drafts = drafts.filter((d) => d !== draft);
        draw();
        if (ok) HUD.toast(`${draft.name.trim() || 'Calendar'} added`);
      }
    };
    const cancel = saved ? h('button', { class: 'bar-btn cal-src-cancel no-drag', type: 'button', onclick: /** @returns {void} closes the box; the saved address stays */ () => { replacing.delete(saved.id); draw(); } }, 'Cancel') : null;
    return h('div', { class: 'cal-src-addr editing' }, input,
      h('button', { class: 'bar-btn cal-src-save no-drag', type: 'button', onclick: onSave }, saved ? 'Save' : 'Add'), cancel, testBtn);
  }

  /**
   * Gives the address box of a row the focus.
   *
   * @param {string} id - a saved calendar's id, or a draft's key
   * @returns {void}
   */
  function focusUrl(id) {
    const row = sheetEl && [...sheetEl.querySelectorAll('.cal-src')].find((r) => r.dataset.id === id || r.dataset.draft === id);
    const input = row && row.querySelector('.cal-src-url');
    if (input) input.focus({ preventScroll: true });
  }

  /**
   * Saves a row's name when it changed; an emptied name goes back to the saved one.
   *
   * @param {Account} saved - the saved calendar
   * @param {HTMLInputElement} input - its name box
   * @returns {void}
   */
  function commitName(saved, input) {
    const v = input.value.trim();
    if (!v) { input.value = saved.name; return; }
    if (v === saved.name) return;
    saved.name = v;
    save((list) => list.map((s) => (s.id === saved.id ? { ...s, name: v } : s)), { redraw: false });
  }

  /**
   * Builds one calendar row: color, name, on/off switch, Remove, then the address line.
   *
   * @param {{saved: Account|null, draft: Draft|null}} r - a saved calendar or a draft
   * @returns {HTMLElement} the row
   */
  function sourceRow(r) {
    const { saved, draft } = r;
    const s = saved || draft;
    const color = h('input', { type: 'color', class: 'settings-color cal-src-color no-drag', title: 'Color of this calendar\'s events' });
    color.value = COLOR_RE.test(s.color) ? s.color.toLowerCase() : PALETTE[0];
    color.addEventListener('change', /** @returns {void} saves the color */ () => {
      if (draft) { draft.color = color.value; return; }
      saved.color = color.value;
      save((list) => list.map((x) => (x.id === saved.id ? { ...x, color: color.value } : x)), { redraw: false });
    });
    const name = h('input', { type: 'text', class: 'hud-input settings-text cal-src-name', spellcheck: 'false', placeholder: 'Name, e.g. Work', 'aria-label': 'Calendar name' });
    name.value = s.name;
    if (draft) name.addEventListener('input', /** @returns {void} keeps the typed name */ () => { draft.name = name.value; });
    else {
      name.addEventListener('change', /** @returns {void} saves the name */ () => commitName(saved, name));
      name.addEventListener('blur', /** @returns {void} saves the name */ () => commitName(saved, name));
    }
    const on = h('input', { type: 'checkbox', class: 'settings-switch cal-src-on' });
    on.checked = s.enabled !== false;
    on.addEventListener('change', /** @returns {void} saves the switch */ () => {
      if (draft) { draft.enabled = on.checked; return; }
      saved.enabled = on.checked;
      save((list) => list.map((x) => (x.id === saved.id ? { ...x, enabled: on.checked } : x)), { redraw: false });
    });
    const label = saved ? saved.name : 'this new calendar';
    const remove = h('button', {
      class: 'bar-btn icon cal-src-remove no-drag', type: 'button', title: 'Remove this calendar', 'aria-label': `Remove ${label}`,
      onclick: /** @returns {void} removes the row; a saved calendar can be brought back with Undo */ () => (saved ? removeSaved(saved) : removeDraft(draft)),
    }, '✕');
    return h('div', { class: `cal-src${draft ? ' draft' : ''}`, 'data-id': saved ? saved.id : null, 'data-draft': draft ? draft.key : null, style: `--cal-color: ${color.value}` },
      h('div', { class: 'cal-src-top' }, color, name,
        h('label', { class: 'settings-switch-wrap', title: 'Show this calendar\'s events' }, on, h('span', { class: 'settings-knob' })),
        remove),
      addressLine(r));
  }

  /**
   * Removes a saved calendar from the sheet and offers Undo; the companion forgets it (and its
   * address) only once the toast leaves without Undo.
   *
   * @param {Account} saved - the calendar
   * @returns {void}
   */
  function removeSaved(saved) {
    removing.add(saved.id);
    replacing.delete(saved.id);
    draw();
    HUD.toast(`${saved.name} removed`, {
      undo: /** @returns {void} brings the row back; nothing was saved */ () => { removing.delete(saved.id); draw(); },
      done: /** @returns {void} saves the list without it */ () => {
        save((list) => list.filter((s) => s.id !== saved.id), { redraw: false }).then(/** @returns {void} */ () => { removing.delete(saved.id); draw(); });
      },
    });
  }

  /**
   * Drops a calendar that was never saved.
   *
   * @param {Draft} draft - the draft
   * @returns {void}
   */
  function removeDraft(draft) {
    drafts = drafts.filter((d) => d !== draft);
    draw();
  }

  /**
   * Adds an empty draft row with its address box open.
   *
   * @returns {void}
   */
  function addDraft() {
    const draft = { key: HUD.uid(), name: '', color: nextColor(), enabled: true, url: '' };
    drafts.push(draft);
    draw();
    focusUrl(draft.key);
  }

  /**
   * Asks the companion to read one calendar once, and says how it went in a toast.
   *
   * @param {{id: string}|{url: string}} what - a saved calendar's id, or a typed address
   * @param {string} name - the calendar's name, for the toast
   * @param {HTMLButtonElement} btn - the Test button (busy while it runs)
   * @returns {Promise<void>} resolves once the toast shows
   */
  async function runTest(what, name, btn) {
    btn.disabled = true;
    btn.textContent = 'Testing…';
    const r = await HUD.request({ t: 'cal.test', ...what }, 30000);
    btn.disabled = false;
    btn.textContent = 'Test';
    if (!r) {
      HUD.toast(`${name}: no answer`, { kind: 'error', reason: HUD.isConnected() ? 'The running companion predates this button. Restart it (stop-companion.ps1, then start-companion.vbs).' : 'The companion is offline. Start it with start-companion.vbs.' });
    } else if (r.ok) {
      HUD.toast(`${name}: found ${r.count} event${r.count === 1 ? '' : 's'}`);
    } else {
      HUD.toast(`${name}: the test failed`, { kind: 'error', reason: String(r.error || 'unknown error') });
    }
  }

  /**
   * Builds the help on where each provider keeps a calendar's secret address.
   *
   * @returns {HTMLElement} the help block
   */
  function help() {
    /**
     * Builds one help line.
     *
     * @param {string} who - the provider
     * @param {string} where - the steps
     * @returns {HTMLElement} the line
     */
    const line = (who, where) => h('li', null, h('b', null, who), ` ${where}`);
    return h('div', { class: 'cal-help settings-note' },
      h('p', null, 'Where to find a calendar\'s secret ICS address:'),
      h('ul', null,
        line('Google Calendar:', 'calendar.google.com → Settings → pick the calendar → Integrate calendar → Secret address in iCal format.'),
        line('Outlook:', 'outlook.com → Settings → Calendar → Shared calendars → Publish a calendar → copy the ICS link.'),
        line('iCloud:', 'Calendar app → share icon next to the calendar → Public Calendar → copy the webcal:// link.')),
      h('p', null, 'Anyone with the address can read that calendar. It stays in the companion and shows here only as "set".'));
  }

  /**
   * Rebuilds the open sheet's calendar list from the saved list, the drafts and the open address boxes.
   *
   * @returns {void}
   */
  function draw() {
    if (!sheetEl) return;
    const add = h('button', { class: 'bar-btn cal-add no-drag', type: 'button', onclick: addDraft, disabled: !accounts }, '+ Add calendar');
    let list;
    if (loadError) {
      list = h('div', { class: 'cal-src-list' },
        h('p', { class: 'settings-status error' }, `Could not load the calendars: ${loadError}`),
        h('button', { class: 'bar-btn cal-retry no-drag', type: 'button', onclick: load }, 'Try again'));
    } else if (!accounts) {
      list = h('div', { class: 'cal-src-list' }, h('p', { class: 'settings-note' }, 'Loading the calendars…'));
    } else {
      const rows = [
        ...accounts.filter((s) => !removing.has(s.id)).map((s) => sourceRow({ saved: s, draft: null })),
        ...drafts.map((d) => sourceRow({ saved: null, draft: d })),
      ];
      list = h('div', { class: 'cal-src-list' }, rows.length ? rows : h('p', { class: 'settings-note' }, 'No calendars yet.'));
    }
    sheetEl.replaceChildren(h('div', { class: 'cal-accounts' }, h('h3', { class: 'settings-group' }, 'Calendars'), list, h('div', { class: 'cal-add-row' }, add), help()));
  }

  /**
   * Fills the calendar sheet's own area with the calendar list (HUD.widgets render hook).
   *
   * @param {HTMLElement} el - the sheet's custom area
   * @returns {() => void} the cleanup the sheet runs when it closes: saves a typed name and drops
   *   unsaved drafts and typed addresses
   */
  function renderSheet(el) {
    sheetEl = el;
    // the list from the last opening may be out of date: rows show once the companion's arrives,
    // so nothing is edited against an old list and the rows never jump under the pointer
    accounts = null;
    drafts = [];
    replacing.clear();
    draw();
    loading = load();
    return /** @returns {void} */ () => {
      if (sheetEl && accounts) {
        for (const row of sheetEl.querySelectorAll('.cal-src[data-id]')) {
          const saved = accounts.find((s) => s.id === row.dataset.id);
          if (saved) commitName(saved, row.querySelector('.cal-src-name'));
        }
      }
      sheetEl = null;
      drafts = [];
      replacing.clear();
    };
  }

  HUD.widgets.register('calendar', { title: 'Calendar', status: statusLine, render: renderSheet });

  return { start };
})();
