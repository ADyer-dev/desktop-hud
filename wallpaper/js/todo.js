HUD.todo = (function () {
  const { $, $$, h, uid } = HUD;
  const NOTE_COLORS = ['#f6d365', '#a8e6cf', '#ffb3c1', '#a0c4ff', '#e2c2ff', '#ffd6a5'];
  let todos = [];
  let notes = [];
  let editing = null; // the <input>/<textarea> receiving relayed keys

  const save = (key, value) => HUD.send({ t: 'store.set', key, value });

  // ---------------------------------------------------------------- todos
  function addTodo() {
    const input = $('#todo-input');
    const text = input.value.trim();
    if (!text) return;
    todos.unshift({ id: uid(), text, done: false, created: Date.now() });
    input.value = '';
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
      const ta = h('textarea', { spellcheck: 'false', 'data-note': n.id, placeholder: 'Type a note…' });
      ta.value = n.text;
      ta.addEventListener('input', () => { n.text = ta.value; saveNotesSoon(); });
      grid.append(h('div', { class: 'note', style: `--note:${n.color}` },
        ta,
        h('div', { class: 'note-tools' },
          h('button', { title: 'Color', onclick: () => { n.color = NOTE_COLORS[(NOTE_COLORS.indexOf(n.color) + 1) % NOTE_COLORS.length]; save('notes', notes); renderNotes(); } }, '●'),
          h('button', { title: 'Delete note', onclick: () => { notes = notes.filter((x) => x !== n); save('notes', notes); renderNotes(); } }, 'Delete'))));
      if (keepEditing === n.id) setEditing(ta);
    }
    if (!notes.length) grid.append(h('div', { class: 'empty' }, 'No notes yet — hit “+ Note”.'));
  }

  function newNote() {
    notes.push({ id: uid(), text: '', color: NOTE_COLORS[notes.length % NOTE_COLORS.length] });
    save('notes', notes);
    renderNotes();
  }

  // ---------------------------------------------------------------- tabs + focus
  function showTab(name) {
    $$('#w-todo .bar-tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
    $$('#w-todo .tab-body').forEach((b) => b.classList.toggle('hidden', b.dataset.body !== name));
    $('#todo-clear').classList.toggle('hidden', name !== 'todos');
    $('#note-new').classList.toggle('hidden', name !== 'notes');
  }

  function setEditing(el) {
    if (editing && editing !== el) { editing.classList.remove('editing'); editing.blur(); }
    editing = el;
    if (el) { el.classList.add('editing'); el.focus({ preventScroll: true }); }
  }

  function start() {
    const input = $('#todo-input');
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); addTodo(); } }); // native (browser) path
    $('#todo-clear').addEventListener('click', () => { todos = todos.filter((t) => !t.done); save('todos', todos); renderTodos(); });
    $('#note-new').addEventListener('click', newNote);
    $$('#w-todo .bar-tab').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));

    HUD.input.register({
      el: $('#w-todo'),
      accepts: (t) => t.matches('input, textarea'),
      onFocus: () => {},
      onBlur: () => setEditing(null),
      onKey: (k) => {
        if (!editing) return;
        const isNote = editing.tagName === 'TEXTAREA';
        HUD.input.editText(editing, k, {
          multiline: isNote,
          onEnter: isNote ? null : addTodo,
          onEscape: () => HUD.input.blur(),
        });
      },
    });
    // Pick the concrete element on press (after the input manager focuses the widget).
    $('#w-todo').addEventListener('mousedown', (e) => {
      const el = e.target.closest('input, textarea');
      setEditing(el || null);
    });

    HUD.on('state', (m) => { todos = m.todos || []; notes = m.notes || []; renderTodos(); renderNotes(); });
    HUD.on('store', (m) => {
      if (m.key === 'todos') { todos = m.value; renderTodos(); }
      if (m.key === 'notes') { notes = m.value; renderNotes(); }
    });
    renderTodos();
    renderNotes();
  }
  return { start };
})();
