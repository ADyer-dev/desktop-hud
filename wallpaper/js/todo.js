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
  // a todo is { id, text, done, created, subs }: subs holds subtasks shaped exactly like their
  // parent, so a task nests as deep as wanted (issue #35). items saved before subtasks existed
  // have no subs field and read as having none. invariant kept by setDone/addFrom: a done task
  // has every subtask done, so checking a parent completes its subtree and reopening (or adding)
  // a subtask reopens every task above it.
  let adding = null; // id of the task whose "add a subtask" box is open; one box at a time

  // every item, parents before their subtasks
  function* walk(items) { for (const t of items) { yield t; yield* walk(t.subs || []); } }

  // ancestors of an item outermost first, ending with the item itself; null when it is gone
  // (another wallpaper instance may have deleted it between our render and the click)
  function pathTo(id, items = todos, trail = []) {
    for (const t of items) {
      const p = [...trail, t];
      if (t.id === id) return p;
      const deeper = pathTo(id, t.subs || [], p);
      if (deeper) return deeper;
    }
    return null;
  }
  const find = (id) => { const p = pathTo(id); return p ? p[p.length - 1] : null; };

  function setDone(t, done) {
    if (done) for (const x of walk([t])) x.done = true;
    else for (const x of pathTo(t.id) || [t]) x.done = false;
  }

  function remove(t) {
    const path = pathTo(t.id);
    const list = path && path.length > 1 ? path[path.length - 2].subs : todos;
    const i = list.indexOf(t);
    if (i >= 0) list.splice(i, 1);
  }

  // adds what is typed in one of the add boxes: the main box (#todo-input) makes a top-level
  // task, newest first; a subtask box (data-parent) appends to that task, in the order typed,
  // and stays open so a run of subtasks is enter, enter, enter.
  function addFrom(el) {
    const text = el.value.replace(/\s+/g, ' ').trim();
    if (!text) return;
    const item = { id: uid(), text, done: false, created: Date.now(), subs: [] };
    const parent = el.dataset.parent ? find(el.dataset.parent) : null;
    if (parent) { (parent.subs = parent.subs || []).push(item); setDone(parent, false); }
    else if (el.dataset.parent) { closeSub(); return; } // parent vanished under us: drop the box rather than file its text at the top level
    else todos.unshift(item);
    el.value = '';
    autoGrow(el); // back to one row
    save('todos', todos);
    renderTodos();
  }

  function openSub(t) {
    adding = t.id;
    renderTodos();
    edit($('#todo-list .todo-add'));
  }

  // removes the subtask box without a re-render, so a click that started on another row's button
  // still lands on the same element (a rebuild between mousedown and mouseup would eat the click)
  function closeSub() {
    adding = null;
    const row = $('#todo-list .todo-add-row');
    if (!row) return;
    if (editing && row.contains(editing)) setEditing(null);
    const ul = row.parentElement;
    row.remove();
    if (!ul.children.length) ul.remove();
  }

  function renderTodos() {
    const list = $('#todo-list');
    // the open subtask box is rebuilt with the rest: carry its text and focus across
    const box = $('#todo-list .todo-add');
    const draft = box ? box.value : '';
    const wasEditing = !!box && editing === box;
    list.textContent = '';
    renderInto(list, todos);
    if (!todos.length) list.append(h('li', { class: 'empty' }, 'Nothing to do. Nice.'));
    const open = todos.filter((t) => !t.done).length;
    $('#todo-count').textContent = open ? String(open) : '';
    const fresh = $('#todo-list .todo-add');
    if (fresh) { fresh.value = draft; autoGrow(fresh); }
    // the box's task was deleted elsewhere (store broadcast): fall back to the main box
    if (wasEditing) setEditing(fresh || $('#todo-input'));
  }

  // one level of the tree into a <ul>: open items first (in stored order), then completed.
  // a task with subtasks (or an open add box) gets a nested <ul> under its row; renderInto
  // recurses so any depth draws the same way.
  function renderInto(ul, items) {
    const sorted = [...items.filter((t) => !t.done), ...items.filter((t) => t.done)];
    for (const t of sorted) {
      const kids = t.subs || [];
      const li = h('li', { class: 'todo-item' + (t.done ? ' done' : '') },
        h('div', { class: 'todo-row' },
          h('button', { class: 'todo-check', onclick: () => { setDone(t, !t.done); save('todos', todos); renderTodos(); } }, t.done ? '✓' : ''),
          h('span', { class: 'todo-text' }, t.text,
            kids.length ? h('span', { class: 'todo-progress', title: 'Subtasks done' }, `${kids.filter((k) => k.done).length}/${kids.length}`) : null),
          h('button', { class: 'todo-sub', title: 'Add a subtask', onclick: () => openSub(t) }, '+'),
          h('button', { class: 'todo-del', title: 'Delete (with its subtasks)', onclick: () => { remove(t); if (adding === t.id) adding = null; save('todos', todos); renderTodos(); } }, '✕')));
      if (kids.length || adding === t.id) {
        const sub = h('ul', { class: 'todo-subs' });
        renderInto(sub, kids);
        if (adding === t.id) {
          sub.append(h('li', { class: 'todo-add-row' },
            h('textarea', { class: 'hud-input autogrow todo-add', rows: '1', 'data-single': true, 'data-parent': t.id, placeholder: 'Add a subtask… (Esc closes)', autocomplete: 'off', spellcheck: 'false' })));
        }
        li.append(sub);
      }
      ul.append(li);
    }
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

  // editable fields of the visible tab, in tab-key order (todos: the main box, then the open subtask box)
  function fields() {
    const tab = currentTab();
    if (tab === 'todos') return [$('#todo-input'), ...$$('#todo-list .todo-add')];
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

  // esc in a subtask box discards it (typed or not) before the keyboard is released
  function escape() {
    if (editing && editing.dataset.parent) closeSub();
    HUD.input.blur();
  }

  function start() {
    // native (browser) path: enter in any add box adds, esc in a subtask box closes it
    $('#w-todo').addEventListener('keydown', (e) => {
      if (!e.target.matches('.todo-add')) return;
      if (e.key === 'Enter') { e.preventDefault(); addFrom(e.target); }
      else if (e.key === 'Escape' && e.target.dataset.parent) { e.preventDefault(); escape(); }
    });
    $('#todo-clear').addEventListener('click', () => {
      // done items go at every level: an open task keeps only its open subtasks
      const prune = (items) => items.filter((t) => !t.done).map((t) => { t.subs = prune(t.subs || []); return t; });
      todos = prune(todos);
      save('todos', todos); renderTodos();
    });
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
      // repo/label rows, label chips and the draft card are part of the issue tab, and the "+"
      // that opens a subtask box leads straight into typing: clicking them keeps the keyboard
      accepts: (t) => t.matches('input, textarea') || !!t.closest('.gh-repo-row, .gh-chip, .gh-card, .todo-sub'),
      // focused from the keyboard (ctrl+`): there was no click to choose a field
      onFocus: () => { if (!editing) setEditing(defaultField()); },
      onBlur: () => {
        // an untouched subtask box does not outlive the click away; a typed one waits as a draft
        const box = $('#todo-list .todo-add');
        setEditing(null);
        if (box && !box.value.trim()) closeSub();
      },
      onKey: (k) => {
        if (widgetKey(k) || !editing) return;
        HUD.input.editText(editing, k, {
          multiline: isMulti(editing),
          onEnter: editing.matches('.todo-add') ? () => addFrom(editing) : null,
          onEscape: escape,
        });
      },
    });
    // native (browser) path for the same widget keys
    $('#w-todo').addEventListener('keydown', (e) => {
      if (widgetKey({ vk: e.keyCode, ch: e.key.length === 1 ? e.key : '', shift: e.shiftKey, ctrl: e.ctrlKey, alt: e.altKey })) e.preventDefault();
    });
    // Pick the concrete element on press (after the input manager focuses the widget).
    $('#w-todo').addEventListener('mousedown', (e) => {
      if (e.target.closest('.gh-chip, .todo-sub')) return; // chips keep the current field; "+" picks its own box on click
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
