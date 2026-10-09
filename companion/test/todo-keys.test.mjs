// todo tab without a mouse (issue #17) and undo for what it deletes (issue #16): ↓ from the add
// box selects the first task, ↑↓ Home End move, Space checks, F2 edits in place, Del deletes.
// Deleting a task or a note and Clear done each show a toast whose Undo puts it all back.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { open } from './harness.mjs';

let hud;
before(async () => { hud = await open(); });
after(() => hud?.close());
beforeEach(() => hud.evaluate(() => { HUD.toast.clear(); HUD.input.blur(); }));

/**
 * Builds a task the way todo.js stores one.
 *
 * @param {string} id - the id
 * @param {boolean} done - checked
 * @param {Array<object>} [subs] - subtasks
 * @returns {{id: string, text: string, done: boolean, created: number, subs: Array<object>}} the task
 */
const task = (id, done = false, subs = []) => ({ id, text: `task ${id}`, done, created: 1, subs });

/**
 * Replaces the task list as a store broadcast from another wallpaper would, then gives the add box the keyboard.
 *
 * @param {Array<object>} todos - the new list
 * @returns {Promise<void>} resolves once rendered
 */
async function seed(todos) {
  await hud.push({ t: 'store', key: 'todos', value: todos });
  await hud.evaluate(() => HUD.todo.edit(document.querySelector('#todo-input')));
}

/**
 * Reads the id of the selected task row.
 *
 * @returns {Promise<string|null>} the id, null when no row is selected
 */
const selected = () => hud.evaluate(() => document.querySelector('#todo-list .todo-item.sel')?.dataset.id ?? null);

/**
 * Returns the newest task list the page saved to the companion store.
 *
 * @returns {Array<object>|undefined} the saved list
 */
const savedTodos = () => hud.sent.filter((m) => m.t === 'store.set' && m.key === 'todos').at(-1)?.value;

test('relayed keys: ↓ selects the first task, ↑↓ walk subtasks too, ↑ from the top goes back to the add box', async () => {
  await seed([task('a'), task('b', false, [task('b1')]), task('c')]);
  await hud.key(40);
  assert.equal(await selected(), 'a');
  await hud.key(40);
  await hud.key(40);
  assert.equal(await selected(), 'b1');
  await hud.key(35); // End
  assert.equal(await selected(), 'c');
  await hud.key(36); // Home
  await hud.key(38);
  assert.equal(await selected(), null);
  assert.equal(await hud.evaluate(() => document.querySelector('#todo-input').classList.contains('editing')), true);
});

test('Space checks the selected task and keeps it selected', async () => {
  await seed([task('a'), task('b', false, [task('b1')])]);
  await hud.key(40);
  await hud.key(40);
  await hud.key(32, { ch: ' ' });
  const b = savedTodos().find((t) => t.id === 'b');
  assert.equal(b.done, true);
  assert.equal(b.subs[0].done, true, 'checking a parent completes its subtasks');
  assert.equal(await selected(), 'b');
});

test('F2 edits the task in place: Enter saves, Esc keeps the old text', async () => {
  await seed([task('a'), task('b')]);
  await hud.key(40);
  await hud.key(113);
  assert.equal(await hud.evaluate(() => document.querySelector('#todo-list .todo-edit')?.value), 'task a');
  await hud.key(65, { ctrl: true }); // select all
  for (const ch of 'new') await hud.key(ch.toUpperCase().charCodeAt(0), { ch });
  await hud.key(13);
  assert.equal(savedTodos().find((t) => t.id === 'a').text, 'new');
  assert.equal(await hud.evaluate(() => !!document.querySelector('#todo-list .todo-edit')), false);
  assert.equal(await selected(), 'a', 'the edited task stays selected');

  await hud.key(113);
  await hud.key(88, { ch: 'x' });
  await hud.key(27);
  assert.equal(await hud.evaluate(() => document.querySelector('#todo-list .todo-item[data-id="a"] .todo-text').firstChild.textContent), 'new');
  assert.equal(await selected(), 'a');
});

test('Del deletes the selected task; the toast\'s Undo puts it back in its place', async () => {
  await seed([task('a'), task('b', false, [task('b1')]), task('c')]);
  await hud.key(40);
  await hud.key(40);
  await hud.key(46);
  assert.deepEqual(savedTodos().map((t) => t.id), ['a', 'c']);
  assert.equal(await selected(), 'c', 'the selection moves on to the next task');
  assert.match(await hud.evaluate(() => document.querySelector('#toasts .toast-text').textContent), /Deleted.*task b.*1 subtask/);
  await hud.click('#toasts .toast-undo');
  assert.deepEqual(savedTodos().map((t) => t.id), ['a', 'b', 'c']);
  assert.deepEqual(savedTodos()[1].subs.map((t) => t.id), ['b1']);
});

test('Clear done says how many went and Undo restores every level as it was', async () => {
  const before = [task('a', false, [task('a1', true), task('a2')]), task('b', true, [task('b1', true)]), task('c')];
  await seed(before);
  await hud.click('#todo-clear');
  assert.deepEqual(savedTodos().map((t) => t.id), ['a', 'c']);
  assert.deepEqual(savedTodos()[0].subs.map((t) => t.id), ['a2']);
  assert.match(await hud.evaluate(() => document.querySelector('#toasts .toast-text').textContent), /Cleared 3 done tasks/);
  await hud.click('#toasts .toast-undo');
  assert.deepEqual(savedTodos(), before);
});

test('deleting a note shows a toast; Undo puts the note back where it was', async () => {
  const notes = [{ id: 'n1', text: 'first', color: '#f6d365' }, { id: 'n2', text: 'second', color: '#a8e6cf' }];
  await hud.push({ t: 'store', key: 'notes', value: notes });
  await hud.click('#w-todo .bar-tab[data-tab="notes"]');
  await hud.click('#notes-grid .note:first-child button[title="Delete note"]');
  const saved = () => hud.sent.filter((m) => m.t === 'store.set' && m.key === 'notes').at(-1)?.value;
  assert.deepEqual(saved().map((n) => n.id), ['n2']);
  assert.match(await hud.evaluate(() => document.querySelector('#toasts .toast-text').textContent), /Note deleted/);
  await hud.click('#toasts .toast-undo');
  assert.deepEqual(saved(), notes);
  await hud.click('#w-todo .bar-tab[data-tab="todos"]');
});

test('browser keys work the same: click a task, Space, F2, Esc, Delete', async () => {
  await seed([task('a'), task('b')]);
  await hud.click('#todo-list .todo-item[data-id="b"] .todo-text');
  assert.equal(await selected(), 'b');
  await hud.press(' ', { vk: 32 });
  assert.equal(savedTodos().find((t) => t.id === 'b').done, true);
  await hud.press('F2', { vk: 113 });
  assert.equal(await hud.evaluate(() => document.activeElement?.classList.contains('todo-edit')), true);
  await hud.press('Escape', { vk: 27 });
  assert.equal(await selected(), 'b');
  await hud.press('ArrowUp', { vk: 38 });
  assert.equal(await selected(), 'a');
  await hud.press('Delete', { vk: 46 });
  assert.deepEqual(savedTodos().map((t) => t.id), ['b']);
});

test('↓ in the add box from the browser selects the first task', async () => {
  await seed([task('a')]);
  await hud.click('#todo-input');
  await hud.press('ArrowDown', { vk: 40 });
  assert.equal(await selected(), 'a');
});

test('no page errors', () => { assert.deepEqual(hud.errors, []); });
