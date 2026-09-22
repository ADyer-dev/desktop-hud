HUD.todo = (function () {
  const { $, $$, h, uid } = HUD;
  const NOTE_COLORS = ['#f6d365', '#a8e6cf', '#ffb3c1', '#a0c4ff', '#e2c2ff', '#ffd6a5'];
  let todos = [];
  let notes = [];
  let editing = null; // the <input>/<textarea> receiving relayed keys

  const save = (key, value) => HUD.send({ t: 'store.set', key, value });

  // ---------------------------------------------------------------- auto-grow
  // .autogrow textareas are as tall as their text (css min/max-height bound them; past the
  // max they scroll and HUD.input.revealCaret keeps the caret in view). data-single ones are
  // one-line fields that wrap instead of scrolling sideways: enter never inserts a newline.
  const isMulti = (el) => el.tagName === 'TEXTAREA' && !el.hasAttribute('data-single');

  function autoGrow(el) {
    if (!el.offsetParent) return; // hidden tab: scrollHeight is 0 there, showTab grows it later
    // height:auto briefly shrinks the content; pin the scroll container so it cannot jump
    const box = el.closest('.notes-grid, .tab-body');
    const st = box ? box.scrollTop : 0;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight + el.offsetHeight - el.clientHeight}px`; // + borders (border-box)
    if (box) box.scrollTop = st;
  }
  const growAll = () => $$('#w-todo .autogrow').forEach(autoGrow);

  // ---------------------------------------------------------------- todos
  function addTodo() {
    const input = $('#todo-input');
    const text = input.value.replace(/\s+/g, ' ').trim();
    if (!text) return;
    todos.unshift({ id: uid(), text, done: false, created: Date.now() });
    input.value = '';
    autoGrow(input); // back to one row
    save('todos', todos);
    renderTodos();
  }

  function renderTodos() {
    const list = $('#todo-list');
    list.textContent = '';
    // Open items first (newest first), then completed.
    const sorted = [...todos.filter((t) => !t.done), ...todos.filter((t) => t.done)];
    for (const t of sorted) {
      list.append(h('li', { class: 'todo-item' + (t.done ? ' done' : '') },
        h('button', { class: 'todo-check', onclick: () => { t.done = !t.done; save('todos', todos); renderTodos(); } }, t.done ? '✓' : ''),
        h('span', { class: 'todo-text' }, t.text),
        h('button', { class: 'todo-del', title: 'Delete', onclick: () => { todos = todos.filter((x) => x !== t); save('todos', todos); renderTodos(); } }, '✕')));
    }
    if (!todos.length) list.append(h('li', { class: 'empty' }, 'Nothing to do. Nice.'));
    const open = todos.filter((t) => !t.done).length;
    $('#todo-count').textContent = open ? String(open) : '';
  }

  // ---------------------------------------------------------------- notes
  let noteSaveTimer = null;
  function saveNotesSoon() { clearTimeout(noteSaveTimer); noteSaveTimer = setTimeout(() => save('notes', notes), 400); }

  function renderNotes() {
    const grid = $('#notes-grid');
    const keepEditing = editing && editing.dataset.note;
    grid.textContent = '';
    for (const n of notes) {
      const ta = h('textarea', { class: 'autogrow', spellcheck: 'false', 'data-note': n.id, placeholder: 'Type a note…' });
      ta.value = n.text;
      ta.addEventListener('input', () => { n.text = ta.value; saveNotesSoon(); });
      grid.append(h('div', { class: 'note', style: `--note:${n.color}` },
        ta,
        h('div', { class: 'note-tools' },
          h('button', { title: 'Color', onclick: () => { n.color = NOTE_COLORS[(NOTE_COLORS.indexOf(n.color) + 1) % NOTE_COLORS.length]; save('notes', notes); renderNotes(); } }, '●'),
          h('button', { title: 'Delete note', onclick: () => { notes = notes.filter((x) => x !== n); save('notes', notes); renderNotes(); } }, 'Delete'))));
      if (keepEditing === n.id) setEditing(ta);
    }
    if (!notes.length) grid.append(h('div', { class: 'empty' }, 'No notes yet — hit “+ Note” (Ctrl+N).'));
    growAll();
  }

  function newNote() {
    const n = { id: uid(), text: '', color: NOTE_COLORS[notes.length % NOTE_COLORS.length] };
    notes.push(n);
    save('notes', notes);
    renderNotes();
    // straight into the new note, so ctrl+n then typing works without a click
    const ta = $(`#notes-grid textarea[data-note="${n.id}"]`);
    if (ta) { edit(ta); ta.scrollIntoView({ block: 'nearest' }); }
  }

  // ---------------------------------------------------------------- tabs + focus
  const TABS = ['todos', 'notes', 'issues'];
  let target = null; // this widget's HUD.input registration
  const currentTab = () => ($('#w-todo .bar-tab.active') || {}).dataset?.tab || 'todos';

  function showTab(name) {
    $$('#w-todo .bar-tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
    $$('#w-todo .tab-body').forEach((b) => b.classList.toggle('hidden', b.dataset.body !== name));
    $('#todo-clear').classList.toggle('hidden', name !== 'todos');
    $('#note-new').classList.toggle('hidden', name !== 'notes');
    $('#gh-submit').classList.toggle('hidden', name !== 'issues');
    HUD.ui.set('todoTab', name);
    growAll(); // fields in a hidden tab could not be measured until now
    if (name === 'issues') HUD.issues.onShow();
  }

  // editable fields of the visible tab, in tab-key order
  function fields() {
    const tab = currentTab();
    if (tab === 'todos') return [$('#todo-input')];
    if (tab === 'notes') return $$('#notes-grid textarea');
    return HUD.issues.fields();
  }
  const defaultField = () => (currentTab() === 'issues' ? HUD.issues.defaultField() : fields()[0]) || null;

  function setEditing(el) {
    if (editing && editing !== el) { editing.classList.remove('editing'); editing.blur(); }
    const changed = editing !== el;
    editing = el;
    if (el) { el.classList.add('editing'); el.focus({ preventScroll: true }); }
    if (changed) HUD.issues.onEdit(el); // opens/closes the repo list
  }

  // give the widget the keyboard (if it does not have it) and edit one specific field
  function edit(el) {
    HUD.input.focus(target);
    setEditing(el);
    if (el) HUD.input.revealCaret(el);
  }

  // widget-level keys, shared by the relayed (wallpaper engine) and native (browser) paths.
  // returns true when consumed. this is what makes the widget usable without a mouse:
  // ctrl+tab switches tabs, tab moves between fields, ctrl+n adds a note.
  function widgetKey(k) {
    if (k.vk === 9 && k.ctrl && !k.alt) {
      const next = TABS[(TABS.indexOf(currentTab()) + (k.shift ? -1 : 1) + TABS.length) % TABS.length];
      showTab(next);
      edit(defaultField());
      return true;
    }
    if (k.vk === 9 && !k.ctrl && !k.alt) {
      const all = fields();
      if (all.length) edit(all[(all.indexOf(editing) + (k.shift ? -1 : 1) + all.length) % all.length]);
      return true;
    }
    if (currentTab() === 'notes' && k.vk === 78 && k.ctrl && !k.alt && !k.shift) { newNote(); return true; }
    if (currentTab() === 'issues' && HUD.issues.onKey(k, editing)) return true;
    return false;
  }

  function start() {
    const input = $('#todo-input');
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); addTodo(); } }); // native (browser) path
    $('#todo-clear').addEventListener('click', () => { todos = todos.filter((t) => !t.done); save('todos', todos); renderTodos(); });
    $('#note-new').addEventListener('click', newNote);
    $$('#w-todo .bar-tab').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));

    // grow on every edit (relayed edits dispatch 'input' too). a paste can smuggle newlines
    // into a one-line field on the native path; the relayed path already flattens them.
    $('#w-todo').addEventListener('input', (e) => {
      const el = e.target;
      if (!el.matches('.autogrow')) return;
      if (el.hasAttribute('data-single') && /[\r\n]/.test(el.value)) el.value = el.value.replace(/\s*[\r\n]+\s*/g, ' ');
      autoGrow(el);
    });
    // resizing the widget changes where text wraps
    new ResizeObserver(growAll).observe($('#w-todo'));

    target = HUD.input.register({
      el: $('#w-todo'),
      // repo/label rows, label chips and the draft card are part of the issue tab: clicking them keeps the keyboard
      accepts: (t) => t.matches('input, textarea') || !!t.closest('.gh-repo-row, .gh-chip, .gh-card'),
      // focused from the keyboard (ctrl+`): there was no click to choose a field
      onFocus: () => { if (!editing) setEditing(defaultField()); },
      onBlur: () => setEditing(null),
      onKey: (k) => {
        if (widgetKey(k) || !editing) return;
        HUD.input.editText(editing, k, {
          multiline: isMulti(editing),
          onEnter: editing.id === 'todo-input' ? addTodo : null,
          onEscape: () => HUD.input.blur(),
        });
      },
    });
    // native (browser) path for the same widget keys
    $('#w-todo').addEventListener('keydown', (e) => {
      if (widgetKey({ vk: e.keyCode, ch: e.key.length === 1 ? e.key : '', shift: e.shiftKey, ctrl: e.ctrlKey, alt: e.altKey })) e.preventDefault();
    });
    // Pick the concrete element on press (after the input manager focuses the widget).
    $('#w-todo').addEventListener('mousedown', (e) => {
      if (e.target.closest('.gh-chip')) return; // chips keep the current field
      const el = e.target.closest('input, textarea');
      setEditing(el || null);
    });

    HUD.on('state', (m) => {
      todos = m.todos || []; notes = m.notes || [];
      renderTodos(); renderNotes();
      // back to the tab that was open before the reload
      const tab = HUD.ui.get('todoTab');
      if (TABS.includes(tab) && tab !== currentTab()) showTab(tab);
    });
    HUD.on('store', (m) => {
      if (m.key === 'todos') { todos = m.value; renderTodos(); }
      if (m.key === 'notes') { notes = m.value; renderNotes(); }
    });
    HUD.issues.start();
    renderTodos();
    renderNotes();
  }
  return { start, edit };
})();
