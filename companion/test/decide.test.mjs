// waiting-on-you widget (issue #10): the count, the oldest question and its recommendation, the
// next 2 titles, the offline line, the click-through, the toggle and the default spot, against
// the headless harness.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { open } from './harness.mjs';

const DAY = 86400000;
const NOW = Date.now();
const ITEMS = [
  { repo: 'claude-code-config', number: 3, title: 'Decide: move spawn caps to the managed-settings tier', question: 'move spawn caps to the managed-settings tier on both machines', recommendation: 'yes, both machines this week', kind: 'decide', createdAt: NOW - 22 * DAY },
  { repo: 'polyframe', number: 10, title: 'Decide: L2 memory direction and context/ folder', question: 'L2 memory direction', recommendation: '', kind: 'decide', createdAt: NOW - 16 * DAY },
  { repo: 'polyframe', number: 11, title: 'Needs Luke: Codex sign-in route per machine', question: 'Codex sign-in route', recommendation: '', kind: 'needs-luke', createdAt: NOW - 16 * DAY },
];
const VIEW = { online: true, count: 21, items: ITEMS };

let hud;
before(async () => {
  hud = await open({
    state: { decide: VIEW },
    handlers: { 'decide.open': () => ({ t: 'decide.opened', ok: true }) },
  });
});
after(() => hud?.close());

/**
 * Reads the text of one element in the page.
 *
 * @param {string} sel - a css selector
 * @returns {Promise<string>} the element's trimmed textContent, '' when absent
 */
const text = (sel) => hud.evaluate((s) => document.querySelector(s)?.textContent.trim() || '', sel);

test('the title bar says Waiting on you with the count', async () => {
  assert.match(await text('#w-decide .win-title'), /Waiting on you/i);
  assert.equal(await text('#decide-count'), '21');
});

test('shows the oldest question, clamped to 2 lines, and its recommendation', async () => {
  assert.equal(await text('#decide-question'), 'move spawn caps to the managed-settings tier on both machines');
  assert.match(await text('#decide-rec'), /yes, both machines this week/);
  const clamp = await hud.evaluate(() => getComputedStyle(document.querySelector('#decide-question')).webkitLineClamp);
  assert.equal(clamp, '2');
  assert.match(await text('#decide-meta'), /22d/);
});

test('shows the next 2 titles small', async () => {
  const titles = await hud.evaluate(() => [...document.querySelectorAll('#decide-next li')].map((li) => li.textContent.trim()));
  assert.deepEqual(titles, [ITEMS[1].title, ITEMS[2].title]);
});

test('an empty recommendation hides the recommendation line', async () => {
  await hud.push({ t: 'decide', online: true, count: 2, items: ITEMS.slice(1) });
  assert.equal(await hud.evaluate(() => document.querySelector('#decide-rec').classList.contains('hidden')), true);
  assert.equal(await text('#decide-count'), '2');
  await hud.push({ t: 'decide', ...VIEW });
  assert.equal(await hud.evaluate(() => document.querySelector('#decide-rec').classList.contains('hidden')), false);
});

test('nothing waiting shows a quiet empty line', async () => {
  await hud.push({ t: 'decide', online: true, count: 0, items: [] });
  assert.match(await text('#decide-body'), /Nothing waiting/);
  assert.equal(await text('#decide-count'), '0');
  await hud.push({ t: 'decide', ...VIEW });
});

test('airhub down shows the quiet offline line', async () => {
  await hud.push({ t: 'decide', ...VIEW, online: false });
  assert.match(await text('#w-decide'), /airhub offline/);
  await hud.push({ t: 'decide', ...VIEW });
  assert.doesNotMatch(await text('#w-decide'), /airhub offline/);
});

test('a malformed view is ignored, not a crash', async () => {
  await hud.push({ t: 'decide', online: true, count: 'x', items: 'nope' });
  await hud.push({ t: 'decide', ...VIEW });
  assert.equal(await text('#decide-count'), '21');
});

test('a click on the panel body asks the companion to open the decide page', async () => {
  await hud.click('#decide-body');
  assert.ok(hud.sent.some((m) => m.t === 'decide.open'), JSON.stringify(hud.sent.map((m) => m.t)));
});

test('the default spot overlaps none of the other default windows', async () => {
  const hits = await hud.evaluate(() => {
    const r = (id) => document.querySelector(`.win[data-win="${id}"]`).getBoundingClientRect();
    const p = r('decide');
    return [...document.querySelectorAll('.win[data-win]')].map((el) => el.dataset.win).filter((id) => id !== 'decide').filter((id) => {
      const o = r(id);
      return p.left < o.right && o.left < p.right && p.top < o.bottom && o.top < p.bottom;
    });
  });
  assert.deepEqual(hits, []);
});

test('the show_decide setting hides the widget', async () => {
  await hud.evaluate(() => HUD.settings.set('show_decide', false));
  assert.equal(await hud.evaluate(() => document.querySelector('#w-decide').classList.contains('hidden')), true);
  await hud.evaluate(() => HUD.settings.reset('show_decide'));
  assert.equal(await hud.evaluate(() => document.querySelector('#w-decide').classList.contains('hidden')), false);
});

test('no page errors', () => { assert.deepEqual(hud.errors, []); });
