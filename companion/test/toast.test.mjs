// shared toasts (issue #11): HUD.toast(text, { kind, reason, undo, ms }) shows short messages in
// one area, with an Undo button when an undo is given, reachable from the keyboard on both key
// paths, and still under reduced motion
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { open } from './harness.mjs';

let hud;
before(async () => { hud = await open(); });
after(() => hud?.close());
beforeEach(() => hud.evaluate(() => HUD.toast.clear()));

/**
 * Reads what the toast area shows.
 *
 * @returns {Promise<Array<{text: string, kind: string, role: string|null, undo: boolean}>>} one entry per toast, oldest first
 */
const toasts = () => hud.evaluate(() => [...document.querySelectorAll('#toasts .toast')].map((t) => ({
  text: t.querySelector('.toast-text').textContent, kind: t.dataset.kind, role: t.getAttribute('role'), undo: !!t.querySelector('.toast-undo'),
})));

test('one toast area, announced politely to screen readers', async () => {
  const area = await hud.evaluate(() => { const a = document.querySelectorAll('#toasts'); return { n: a.length, live: a[0]?.getAttribute('aria-live') }; });
  assert.deepEqual(area, { n: 1, live: 'polite' });
});

test('an info toast shows its text and goes away by itself', async () => {
  // read in the same page turn: a second round trip can outlast the 150 ms under load
  const shown = await hud.evaluate(() => { HUD.toast('Layout saved', { ms: 150 }); const t = document.querySelector('#toasts .toast'); return [t.querySelector('.toast-text').textContent, t.dataset.kind, t.getAttribute('role'), !!t.querySelector('.toast-undo')]; });
  assert.deepEqual(shown, ['Layout saved', 'info', 'status', false]);
  await hud.waitFor(() => !document.querySelector('#toasts .toast'), { timeout: 2000 });
});

test('an error toast is an alert and shows the reason under the text', async () => {
  await hud.evaluate(() => HUD.toast('Could not save the calendar', { kind: 'error', reason: 'companion offline' }));
  const [t] = await toasts();
  assert.equal(t.kind, 'error');
  assert.equal(t.role, 'alert');
  assert.equal(await hud.evaluate(() => document.querySelector('#toasts .toast .toast-reason').textContent), 'companion offline');
});

test('Undo runs the undo once and closes the toast', async () => {
  await hud.evaluate(() => { window.__undone = 0; HUD.toast('Clock hidden', { undo: () => { window.__undone++; } }); });
  assert.equal((await toasts())[0].undo, true);
  assert.equal(await hud.evaluate(() => document.querySelector('#toasts .toast-undo').tagName), 'BUTTON', 'a real button: tab and enter reach it');
  await hud.click('#toasts .toast-undo');
  assert.equal(await hud.evaluate(() => window.__undone), 1);
  assert.deepEqual(await toasts(), []);
});

test('the close button dismisses a toast without undoing', async () => {
  await hud.evaluate(() => { window.__undone = 0; HUD.toast('Clock hidden', { undo: () => { window.__undone++; } }); });
  await hud.click('#toasts .toast-close');
  assert.deepEqual(await toasts(), []);
  assert.equal(await hud.evaluate(() => window.__undone), 0);
});

test('relayed keys (wallpaper engine): Enter undoes, Esc dismisses, once the toast has the keyboard', async () => {
  await hud.evaluate(() => { window.__undone = 0; HUD.toast('Clock hidden', { undo: () => { window.__undone++; } }); });
  await hud.click('#toasts .toast-text');
  await hud.key(13);
  assert.equal(await hud.evaluate(() => window.__undone), 1);
  await hud.evaluate(() => HUD.toast('Todo hidden', { undo: () => { window.__undone++; } }));
  await hud.click('#toasts .toast-text');
  await hud.key(27);
  assert.deepEqual(await toasts(), []);
  assert.equal(await hud.evaluate(() => window.__undone), 1);
});

test('at most three toasts at a time, the oldest goes first', async () => {
  await hud.evaluate(() => { for (const n of [1, 2, 3, 4]) HUD.toast(`t${n}`); });
  assert.deepEqual((await toasts()).map((t) => t.text), ['t2', 't3', 't4']);
});

test('reduced motion: toasts appear without animation', async () => {
  await hud.reducedMotion(true);
  try {
    await hud.evaluate(() => HUD.toast('still'));
    assert.equal(await hud.evaluate(() => getComputedStyle(document.querySelector('#toasts .toast')).animationName), 'none');
  } finally { await hud.reducedMotion(false); }
  await hud.evaluate(() => { HUD.toast.clear(); HUD.toast('moving'); });
  assert.notEqual(await hud.evaluate(() => getComputedStyle(document.querySelector('#toasts .toast')).animationName), 'none');
});

test('no errors in the page', () => {
  assert.deepEqual(hud.errors, []);
});
