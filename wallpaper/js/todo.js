HUD.todo = (function () {
  const { $, $$, h, uid } = HUD;
  const NOTE_COLORS = ['#f6d365', '#a8e6cf', '#ffb3c1', '#a0c4ff', '#e2c2ff', '#ffd6a5'];
  const SHORT = 40; // characters of a task's text quoted in a toast
  let todos = [];
  let notes = [];
  let editing = null; // the <input>/<textarea> receiving relayed keys

  /**
   * Saves one store key through the companion.
   *
   * @param {string} key - store key ('todos' or 'notes')
   * @param {unknown} value - the new value
   * @returns {void}
   */
  const save = (key, value) => HUD.send({ t: 'store.set', key, value });

  /**
   * Shortens a task's text for a toast.
   *
   * @param {string} text - the text
   * @returns {string} at most SHORT characters, with an ellipsis when cut
   */
  const short = (text) => (text.length > SHORT ? `${text.slice(0, SHORT - 1)}…` : text);

  // ---------------------------------------------------------------- auto-grow
  // .autogrow textareas are as tall as their text (css min/max-height bound them; past the
  // max they scroll and HUD.input.revealCaret keeps the caret in view). data-single ones are
  // one-line fields that wrap instead of scrolling sideways: enter never inserts a newline.

  /**
   * Tells whether a field takes newlines.
   *
   * @param {HTMLElement} el - a field
   * @returns {boolean} true for a multi-line textarea
   */
  const isMulti = (el) => el.tagName === 'TEXTAREA' && !el.hasAttribute('data-single');

  /**
   * Sizes an auto-grow textarea to its text.
   *
   * @param {HTMLTextAreaElement} el - the field
   * @returns {void}
   */
  function autoGrow(el) {
    if (!el.offsetParent) return; // hidden tab: scrollHeight is 0 there, showTab grows it later
    // height:auto briefly shrinks the content; pin the scroll container so it cannot jump
    const box = el.closest('.notes-grid, .tab-body');
    const st = box ? box.scrollTop : 0;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight + el.offsetHeight - el.clientHeight}px`; // + borders (border-box)
    if (box) box.scrollTop = st;
  }

  /**
   * Sizes every auto-grow field of the widget.
   *
   * @returns {void}
   */
  const growAll = () => $$('#w-todo .autogrow').forEach(autoGrow);

  // ---------------------------------------------------------------- todos
  // a todo is { id, text, done, created, subs }: subs holds subtasks shaped exactly like their
  // parent, so a task nests as deep as wanted (issue #35). items saved before subtasks existed
  // have no subs field and read as having none. invariant kept by setDone/addFrom: a done task
  // has every subtask done, so checking a parent completes its subtree and reopening (or adding)
  // a subtask reopens every task above it.
  let adding = null;   // id of the task whose "add a subtask" box is open; one box at a time
  // keyboard on the list (issue #17): the selected row takes ↑↓ Home End, Space, F2/Enter, Del, +
  let selected = null; // id of the selected task row; null while a text box has the keyboard
  let renaming = null; // id of the task being edited in place

  /**
   * Walks every item, parents before their subtasks.
   *
   * @param {Array<object>} items - a level of the tree
   * @yields {object} each task
   * @returns {Generator<object>} the walk
   */
  function* walk(items) { for (const t of items) { yield t; yield* walk(t.subs || []); } }

  /**
   * Finds the ancestors of an item, outermost first, ending with the item itself.
   *
   * @param {string} id - the task id
   * @param {Array<object>} [items] - the level to search
   * @param {Array<object>} [trail] - ancestors so far
   * @returns {Array<object>|null} the path; null when the item is gone (another wallpaper
   *   instance may have deleted it between our render and the click)
   */
  function pathTo(id, items = todos, trail = []) {
    for (const t of items) {
      const p = [...trail, t];
      if (t.id === id) return p;
      const deeper = pathTo(id, t.subs || [], p);
      if (deeper) return deeper;
    }
    return null;
  }

  /**
   * Finds a task anywhere in the tree.
   *
   * @param {string} id - the task id
   * @returns {object|null} the task
   */
  const find = (id) => { const p = pathTo(id); return p ? p[p.length - 1] : null; };

  /**
   * Checks or reopens a task, keeping the invariant above.
   *
   * @param {object} t - the task
   * @param {boolean} done - the new state
   * @returns {void}
   */
  function setDone(t, done) {
    if (done) for (const x of walk([t])) x.done = true;
    else for (const x of pathTo(t.id) || [t]) x.done = false;
  }

  /**
   * @typedef {{parentId: string|null, index: number, item: object}} Removed - where a removed task sat
   */

  /**
   * Takes a task (with its subtasks) out of the tree.
   *
   * @param {object} t - the task
   * @returns {Removed} where it was, for an undo
   */
  function detach(t) {
    const path = pathTo(t.id);
    const parent = path && path.length > 1 ? path[path.length - 2] : null;
    const list = parent ? parent.subs : todos;
    const index = list.indexOf(t);
    if (index >= 0) list.splice(index, 1);
    return { parentId: parent ? parent.id : null, index, item: t };
  }

  /**
   * Puts removed tasks back where they were (the undo of a delete or Clear done), then saves.
   *
   * @param {Removed[]} entries - in the order they were removed: top-down, by ascending index
   * @returns {void}
   * @remarks A task already back (another wallpaper undid it) is skipped; a parent that is gone
   *   meanwhile puts the task at the top level. An open task reopens the tasks above it.
   */
  function restore(entries) {
    for (const { parentId, index, item } of entries) {
      if (find(item.id)) continue;
      const parent = parentId ? find(parentId) : null;
      const list = parent ? (parent.subs = parent.subs || []) : todos;
      list.splice(Math.max(0, Math.min(index, list.length)), 0, item);
      if (!item.done) setDone(item, false);
    }
    save('todos', todos);
    renderTodos();
  }

  /**
   * Checks or reopens a task and saves.
   *
   * @param {object} t - the task
   * @returns {void}
   */
  function toggle(t) {
    setDone(t, !t.done);
    save('todos', todos);
    renderTodos();
  }

  /**
   * Deletes a task and its subtasks, and offers Undo in a toast (issue #16).
   *
   * @param {object} t - the task
   * @returns {void}
   */
  function deleteTask(t) {
    const gone = new Set([...walk([t])].map((x) => x.id));
    if (selected === t.id) {
      // the keyboard moves on to the next row left, else the one before, else the add box
      const ids = order(), i = ids.indexOf(t.id);
      selected = ids.slice(i + 1).find((id) => !gone.has(id)) || ids.slice(0, Math.max(0, i)).reverse().find((id) => !gone.has(id)) || null;
      if (!selected && HUD.input.active() === target) setEditing($('#todo-input'));
    }
    if (adding && gone.has(adding)) adding = null;
    if (renaming && gone.has(renaming)) renaming = null;
    const entry = detach(t);
    save('todos', todos);
    renderTodos();
    const n = gone.size - 1;
    HUD.toast(`Deleted “${short(t.text)}”${n ? ` and its ${n} subtask${n === 1 ? '' : 's'}` : ''}`, {
      undo: /** @returns {void} puts the task back */ () => restore([entry]),
    });
  }

  /**
   * Removes done tasks at one level, recursing into the open ones.
   *
   * @param {Array<object>} items - a level of the tree
   * @param {string|null} parentId - the level's parent
   * @param {Removed[]} out - collects what went, top-down
   * @returns {Array<object>} the open tasks of the level
   */
  function pruneDone(items, parentId, out) {
    const kept = [];
    items.forEach(/** @param {object} t - a task @param {number} index - its place @returns {void} */ (t, index) => {
      if (t.done) { out.push({ parentId, index, item: t }); return; }
      t.subs = pruneDone(t.subs || [], t.id, out);
      kept.push(t);
    });
    return kept;
  }

  /**
   * Removes every done task at every level (an open task keeps only its open subtasks) and
   * offers Undo in a toast (issue #16).
   *
   * @returns {void}
   */
  function clearDone() {
    const removed = [];
    todos = pruneDone(todos, null, removed);
    if (!removed.length) return;
    if (selected && !find(selected)) selected = null;
    save('todos', todos);
    renderTodos();
    const n = removed.reduce((sum, e) => sum + [...walk([e.item])].length, 0);
    HUD.toast(`Cleared ${n} done task${n === 1 ? '' : 's'}`, { undo: /** @returns {void} puts them all back */ () => restore(removed) });
  }

  /**
   * Adds what is typed in one of the add boxes: the main box (#todo-input) makes a top-level
   * task, newest first; a subtask box (data-parent) appends to that task, in the order typed,
   * and stays open so a run of subtasks is enter, enter, enter.
   *
   * @param {HTMLTextAreaElement} el - the add box
   * @returns {void}
   */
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

  /**
   * Opens the "add a subtask" box under a task and puts the keyboard in it.
   *
   * @param {object} t - the parent task
   * @returns {void}
   */
  function openSub(t) {
    adding = t.id;
    renderTodos();
    edit($('#todo-list .todo-add'));
  }

  /**
   * Removes the subtask box without a re-render, so a click that started on another row's
   * button still lands on the same element (a rebuild between mousedown and mouseup would eat the click).
   *
   * @returns {void}
   */
  function closeSub() {
    adding = null;
    const row = $('#todo-list .todo-add-row');
    if (!row) return;
    if (editing && row.contains(editing)) setEditing(null);
    const ul = row.parentElement;
    row.remove();
    if (!ul.children.length) ul.remove();
  }

  // ---------------------------------------------------------------- selection and edit in place

  /**
   * Lists the task rows in screen order, subtasks included.
   *
   * @returns {string[]} task ids
   */
  const order = () => $$('#todo-list .todo-item').map((li) => li.dataset.id);

  /**
   * Finds a task's row.
   *
   * @param {string} id - the task id
   * @returns {HTMLElement|null} its .todo-item
   */
  const rowOf = (id) => $(`#todo-list .todo-item[data-id="${CSS.escape(id)}"]`);

  /**
   * Marks the selected row and, while the widget has the keyboard, gives it the browser focus.
   *
   * @returns {void}
   */
  function showSelection() {
    $$('#todo-list .todo-item.sel').forEach((li) => li.classList.remove('sel'));
    const li = selected ? rowOf(selected) : null;
    if (!li) return;
    li.classList.add('sel');
    const row = li.querySelector(':scope > .todo-row');
    if (HUD.input.active() !== target || !row) return;
    row.focus({ preventScroll: true });
    if (row.scrollIntoView) row.scrollIntoView({ block: 'nearest' });
  }

  /**
   * Selects a task row: the keyboard leaves the text boxes for the list.
   *
   * @param {string} id - the task id
   * @returns {void}
   */
  function select(id) {
    setEditing(null);
    selected = id;
    showSelection();
  }

  /**
   * Opens a task's text for editing in place (F2, Enter or a double-click).
   *
   * @param {object} t - the task
   * @returns {void}
   */
  function rename(t) {
    closeSub();
    renaming = t.id;
    renderTodos();
    const box = $('#todo-list .todo-edit');
    if (!box) return;
    edit(box);
    box.setSelectionRange(box.value.length, box.value.length);
  }

  /**
   * Closes the edit-in-place box.
   *
   * @param {boolean} keep - true saves the typed text (an empty text keeps the old one)
   * @param {boolean} reselect - true puts the keyboard back on the task's row
   * @returns {void}
   */
  function endRename(keep, reselect) {
    const id = renaming;
    if (!id) return;
    const box = $('#todo-list .todo-edit');
    const t = find(id);
    renaming = null;
    if (box && editing === box) setEditing(null);
    const text = box ? box.value.replace(/\s+/g, ' ').trim() : '';
    if (keep && t && text && text !== t.text) { t.text = text; save('todos', todos); }
    if (reselect && t) selected = id;
    renderTodos();
  }

  /**
   * Handles a key while a task row is selected; shared by both key paths.
   *
   * @param {{vk: number, ch: string, shift: boolean, ctrl: boolean, alt: boolean}} k - the key
   * @returns {boolean} true when the key was the list's
   */
  function listKey(k) {
    if (k.ctrl || k.alt) return false;
    const ids = order(), i = ids.indexOf(selected), t = find(selected);
    if (!t || i < 0) { selected = null; return false; }
    switch (k.vk) {
      case 40: select(ids[Math.min(i + 1, ids.length - 1)]); return true;      // ↓
      case 38: if (i === 0) edit($('#todo-input')); else select(ids[i - 1]); return true; // ↑, past the top: the add box
      case 36: select(ids[0]); return true;                                     // Home
      case 35: select(ids[ids.length - 1]); return true;                        // End
      case 32: toggle(t); return true;                                          // Space
      case 46: deleteTask(t); return true;                                      // Del
      case 113: case 13: rename(t); return true;                                // F2, Enter
      case 27: edit($('#todo-input')); return true;                             // Esc: back to the add box
      default:
        if (k.ch === '+') { openSub(t); return true; }
        return false;
    }
  }

  /**
   * Redraws the task list, carrying open boxes (subtask, edit in place) and the selection across.
   *
   * @returns {void}
   */
  function renderTodos() {
    const list = $('#todo-list');
    // the open subtask box is rebuilt with the rest: carry its text and focus across
    const box = $('#todo-list .todo-add');
    const draft = box ? box.value : '';
    const wasEditing = !!box && editing === box;
    const rbox = $('#todo-list .todo-edit');
    const rdraft = rbox ? rbox.value : null;
    const wasRenaming = !!rbox && editing === rbox;
    if (renaming && !find(renaming)) renaming = null;
    if (selected && !find(selected)) selected = null;
    list.textContent = '';
    renderInto(list, todos);
    if (!todos.length) list.append(h('li', { class: 'empty' }, 'Nothing to do. Nice.'));
    const open = todos.filter((t) => !t.done).length;
    $('#todo-count').textContent = open ? String(open) : '';
    const fresh = $('#todo-list .todo-add');
    if (fresh) { fresh.value = draft; autoGrow(fresh); }
    const freshEdit = $('#todo-list .todo-edit');
    if (freshEdit) { freshEdit.value = rdraft ?? find(renaming).text; autoGrow(freshEdit); }
    // the box's task was deleted elsewhere (store broadcast): fall back to the main box
    if (wasEditing) setEditing(fresh || $('#todo-input'));
    else if (wasRenaming) setEditing(freshEdit || $('#todo-input'));
    else showSelection();
  }

  /**
   * Draws one level of the tree into a <ul>: open items first (in stored order), then completed.
   * A task with subtasks (or an open add box) gets a nested <ul> under its row; the recursion
   * draws any depth the same way.
   *
   * @param {HTMLElement} ul - the list element
   * @param {Array<object>} items - the level
   * @returns {void}
   */
  function renderInto(ul, items) {
    const sorted = [...items.filter((t) => !t.done), ...items.filter((t) => t.done)];
    for (const t of sorted) {
      const kids = t.subs || [];
      const progress = kids.length ? h('span', { class: 'todo-progress', title: 'Subtasks done' }, `${kids.filter((k) => k.done).length}/${kids.length}`) : null;
      const text = renaming === t.id
        ? h('textarea', { class: 'hud-input autogrow todo-edit', rows: '1', 'data-single': true, 'data-edit': t.id, 'aria-label': 'Edit task (Enter saves, Esc cancels)', autocomplete: 'off', spellcheck: 'false' })
        : h('span', { class: 'todo-text', title: 'Double-click or F2 edits', ondblclick: /** @returns {void} */ () => rename(t) }, t.text, progress);
      const li = h('li', { class: 'todo-item' + (t.done ? ' done' : ''), 'data-id': t.id },
        h('div', { class: 'todo-row', tabindex: '-1' },
          h('button', { class: 'todo-check', title: 'Check (Space)', onclick: /** @returns {void} */ () => toggle(t) }, t.done ? '✓' : ''),
          text,
          h('button', { class: 'todo-sub', title: 'Add a subtask (+)', onclick: /** @returns {void} */ () => openSub(t) }, '+'),
          h('button', { class: 'todo-del', title: 'Delete with its subtasks (Del)', onclick: /** @returns {void} */ () => deleteTask(t) }, '✕')));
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

  /**
   * Saves the notes after typing pauses for 400 ms.
   *
   * @returns {void}
   */
  function saveNotesSoon() { clearTimeout(noteSaveTimer); noteSaveTimer = setTimeout(() => save('notes', notes), 400); }

  /**
   * Deletes a note and offers Undo in a toast (issue #16).
   *
   * @param {{id: string, text: string, color: string}} n - the note
   * @returns {void}
   */
  function deleteNote(n) {
    const index = notes.indexOf(n);
    notes = notes.filter((x) => x !== n);
    save('notes', notes);
    renderNotes();
    HUD.toast(n.text.trim() ? `Note deleted: “${short(n.text.trim().replace(/\s+/g, ' '))}”` : 'Note deleted', {
      undo: /** @returns {void} puts the note back in its place */ () => {
        if (notes.some((x) => x.id === n.id)) return;
        notes.splice(Math.max(0, Math.min(index, notes.length)), 0, n);
        save('notes', notes);
        renderNotes();
      },
    });
  }

  /**
   * Redraws the sticky notes, keeping the one being typed in.
   *
   * @returns {void}
   */
  function renderNotes() {
    const grid = $('#notes-grid');
    const keepEditing = editing && editing.dataset.note;
    grid.textContent = '';
    for (const n of notes) {
      const ta = h('textarea', { class: 'autogrow', spellcheck: 'false', 'data-note': n.id, placeholder: 'Type a note…' });
      ta.value = n.text;
      ta.addEventListener('input', /** @returns {void} */ () => { n.text = ta.value; saveNotesSoon(); });
      grid.append(h('div', { class: 'note', style: `--note:${n.color}` },
        ta,
        h('div', { class: 'note-tools' },
          h('button', { title: 'Color', onclick: /** @returns {void} */ () => { n.color = NOTE_COLORS[(NOTE_COLORS.indexOf(n.color) + 1) % NOTE_COLORS.length]; save('notes', notes); renderNotes(); } }, '●'),
          h('button', { title: 'Delete note', onclick: /** @returns {void} */ () => deleteNote(n) }, 'Delete'))));
      if (keepEditing === n.id) setEditing(ta);
    }
    if (!notes.length) grid.append(h('div', { class: 'empty' }, 'No notes yet — hit “+ Note” (Ctrl+N).'));
    growAll();
  }

  /**
   * Adds an empty note and puts the keyboard in it.
   *
   * @returns {void}
   */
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

  /**
   * Names the visible tab.
   *
   * @returns {string} todos, notes or issues
   */
  const currentTab = () => ($('#w-todo .bar-tab.active') || {}).dataset?.tab || 'todos';

  /**
   * Shows one tab and its bar button.
   *
   * @param {string} name - todos, notes or issues
   * @returns {void}
   */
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

  /**
   * Lists the editable fields of the visible tab, in tab-key order (todos: the main box, then
   * the open subtask box).
   *
   * @returns {HTMLElement[]} the fields
   */
  function fields() {
    const tab = currentTab();
    if (tab === 'todos') return [$('#todo-input'), ...$$('#todo-list .todo-add')];
    if (tab === 'notes') return $$('#notes-grid textarea');
    return HUD.issues.fields();
  }

  /**
   * Names the field the keyboard lands in when the tab is entered.
   *
   * @returns {HTMLElement|null} the field
   */
  const defaultField = () => (currentTab() === 'issues' ? HUD.issues.defaultField() : fields()[0]) || null;

  /**
   * Makes one field the one relayed keys edit; a field taking the keyboard ends a row selection.
   *
   * @param {HTMLElement|null} el - the field, null for none
   * @returns {void}
   */
  function setEditing(el) {
    if (editing && editing !== el) { editing.classList.remove('editing'); editing.blur(); }
    const changed = editing !== el;
    editing = el;
    if (el) {
      if (selected) { selected = null; showSelection(); }
      el.classList.add('editing');
      el.focus({ preventScroll: true });
    }
    if (changed) HUD.issues.onEdit(el); // opens/closes the repo list
  }

  /**
   * Gives the widget the keyboard (if it does not have it) and edits one specific field.
   *
   * @param {HTMLElement|null} el - the field
   * @returns {void}
   * @example
   * HUD.todo.edit(document.querySelector('#gh-title'));
   */
  function edit(el) {
    HUD.input.focus(target);
    setEditing(el);
    if (el) HUD.input.revealCaret(el);
  }

  /**
   * Handles widget-level keys, shared by the relayed (wallpaper engine) and native (browser)
   * paths. This is what makes the widget usable without a mouse: ctrl+tab switches tabs, tab
   * moves between fields, ↓ in the add box goes to the list, ctrl+n adds a note.
   *
   * @param {{vk: number, ch: string, shift: boolean, ctrl: boolean, alt: boolean}} k - the key
   * @returns {boolean} true when consumed
   */
  function widgetKey(k) {
    if (renaming && k.vk === 9) endRename(true, false);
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
    if (currentTab() === 'todos') {
      if (selected && !editing) return listKey(k);
      const first = order()[0];
      if (k.vk === 40 && !k.ctrl && !k.alt && !k.shift && editing && editing.id === 'todo-input' && first) { select(first); return true; }
    }
    if (currentTab() === 'notes' && k.vk === 78 && k.ctrl && !k.alt && !k.shift) { newNote(); return true; }
    if (currentTab() === 'issues' && HUD.issues.onKey(k, editing)) return true;
    return false;
  }

  /**
   * Esc in a text box: a subtask box is discarded (typed or not), then the keyboard is released.
   *
   * @returns {void}
   */
  function escape() {
    if (editing && editing.dataset.parent) closeSub();
    HUD.input.blur();
  }

  /**
   * Wires the widget: buttons, tabs, both key paths, and the store.
   *
   * @returns {void}
   * @example
   * HUD.todo.start(); // main.js
   */
  function start() {
    // native (browser) path: enter in any add box adds, esc in a subtask box closes it; enter
    // and esc in the edit-in-place box save or cancel. handled keys go no further, so the
    // widget-key listener below never sees them a second time
    $('#w-todo').addEventListener('keydown', /** @param {KeyboardEvent} e - the key @returns {void} */ (e) => {
      let done = false;
      if (e.target.matches('.todo-edit')) {
        if (e.key === 'Enter') { endRename(true, true); done = true; }
        else if (e.key === 'Escape') { endRename(false, true); done = true; }
      } else if (e.target.matches('.todo-add')) {
        if (e.key === 'Enter') { addFrom(e.target); done = true; }
        else if (e.key === 'Escape' && e.target.dataset.parent) { escape(); done = true; }
      }
      if (done) { e.preventDefault(); e.stopImmediatePropagation(); }
    });
    $('#todo-clear').addEventListener('click', clearDone);
    $('#note-new').addEventListener('click', newNote);
    $$('#w-todo .bar-tab').forEach((b) => b.addEventListener('click', /** @returns {void} */ () => showTab(b.dataset.tab)));

    // grow on every edit (relayed edits dispatch 'input' too). a paste can smuggle newlines
    // into a one-line field on the native path; the relayed path already flattens them.
    $('#w-todo').addEventListener('input', /** @param {Event} e - the edit @returns {void} */ (e) => {
      const el = e.target;
      if (!el.matches('.autogrow')) return;
      if (el.hasAttribute('data-single') && /[\r\n]/.test(el.value)) el.value = el.value.replace(/\s*[\r\n]+\s*/g, ' ');
      autoGrow(el);
    });
    // resizing the widget changes where text wraps
    new ResizeObserver(growAll).observe($('#w-todo'));

    target = HUD.input.register({
      el: $('#w-todo'),
      // repo/label rows, label chips and the draft card are part of the issue tab, the "+" that
      // opens a subtask box leads straight into typing, and a task row takes list keys: clicking
      // them keeps the keyboard
      accepts: /** @param {Element} t - the pressed element @returns {boolean} true when the press keeps the keyboard */ (t) => t.matches('input, textarea') || !!t.closest('.gh-repo-row, .gh-chip, .gh-card, .todo-sub, .todo-row'),
      // focused from the keyboard (ctrl+`): there was no click to choose a field
      onFocus: /** @returns {void} */ () => { if (!editing && !selected) setEditing(defaultField()); },
      onBlur: /** @returns {void} */ () => {
        if (renaming) endRename(true, false);
        // an untouched subtask box does not outlive the click away; a typed one waits as a draft
        const box = $('#todo-list .todo-add');
        setEditing(null);
        if (selected) { selected = null; showSelection(); }
        if (box && !box.value.trim()) closeSub();
      },
      onKey: /** @param {{vk: number, ch: string, shift: boolean, ctrl: boolean, alt: boolean}} k - a relayed key @returns {void} */ (k) => {
        if (widgetKey(k) || !editing) return;
        const el = editing;
        HUD.input.editText(el, k, {
          multiline: isMulti(el),
          onEnter: el.matches('.todo-add') ? () => addFrom(el) : el.matches('.todo-edit') ? () => endRename(true, true) : null,
          onEscape: el.matches('.todo-edit') ? () => endRename(false, true) : escape,
        });
      },
    });
    // native (browser) path for the same widget keys
    $('#w-todo').addEventListener('keydown', /** @param {KeyboardEvent} e - the key @returns {void} */ (e) => {
      if (widgetKey({ vk: e.keyCode, ch: e.key.length === 1 ? e.key : '', shift: e.shiftKey, ctrl: e.ctrlKey, alt: e.altKey })) e.preventDefault();
    });
    // Pick the concrete element on press (after the input manager focuses the widget): a field,
    // or a task row (not its buttons) for the list keys
    $('#w-todo').addEventListener('mousedown', /** @param {MouseEvent} e - the press @returns {void} */ (e) => {
      if (e.target.closest('.gh-chip, .todo-sub')) return; // chips keep the current field; "+" picks its own box on click
      if (renaming && !e.target.closest('.todo-edit')) endRename(true, false);
      const el = e.target.closest('input, textarea');
      const row = !el && !e.target.closest('button') ? e.target.closest('#todo-list .todo-item') : null;
      if (row) select(row.dataset.id);
      else setEditing(el || null);
    });

    HUD.on('state', /** @param {{todos?: Array<object>, notes?: Array<object>}} m - the hello state @returns {void} */ (m) => {
      todos = m.todos || []; notes = m.notes || [];
      renderTodos(); renderNotes();
      // back to the tab that was open before the reload
      const tab = HUD.ui.get('todoTab');
      if (TABS.includes(tab) && tab !== currentTab()) showTab(tab);
    });
    HUD.on('store', /** @param {{key: string, value: Array<object>}} m - a store change from another wallpaper @returns {void} */ (m) => {
      if (m.key === 'todos') { todos = m.value; renderTodos(); }
      if (m.key === 'notes') { notes = m.value; renderNotes(); }
    });
    HUD.issues.start();
    renderTodos();
    renderNotes();
  }
  return { start, edit };
})();
