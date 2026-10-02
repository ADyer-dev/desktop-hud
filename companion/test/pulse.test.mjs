// pulse widget (issue #6): spend, burn rate, limit bars with reset countdowns, health, the
// offline line, the click-through and the default spot, against the headless harness.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { open } from './harness.mjs';

const NOW = Date.now();
const SNAPSHOT = {
  serverNow: NOW,
  sources: {
    burn: { value: { date: '2026-10-01', todayUsd: 40.2, ratePerHour: 18.75, monthUsd: 40.2, planUsd: 200 }, at: NOW, stale: false, error: null },
    limits: { value: { five_hour: { used_percentage: 8, resets_at: Math.round((NOW + (107 * 60 + 30) * 1000) / 1000) }, seven_day: { used_percentage: 24, resets_at: Math.round((NOW + (3 * 86400 + 4 * 3600 + 1800) * 1000) / 1000) } }, at: NOW, stale: false, error: null },
    health: { value: { score: 82, detractors: [{ key: 'disk', points: 8, reason: 'C: 91% full', fix: 'clean temp' }, { key: 'ci', points: 10, reason: 'CI red on polyframe', fix: 'gh run list' }] }, at: NOW, stale: false, error: null },
  },
};

let hud;
before(async () => {
  hud = await open({
    state: { pulse: { online: true, skew: 0, snapshot: SNAPSHOT } },
    handlers: { 'pulse.open': () => ({ t: 'pulse.opened', ok: true }) },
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

test('shows today\'s spend big and the burn rate per hour', async () => {
  assert.equal(await text('#pulse-today'), '$40.20');
  assert.equal(await text('#pulse-rate'), '$18.75/h');
});

test('shows the 5-hour and 7-day bars with percentages and reset countdowns', async () => {
  assert.match(await text('#pulse-five'), /5h.*8%.*1h 47m/);
  assert.match(await text('#pulse-seven'), /7d.*24%.*3d 4h/);
  const widths = await hud.evaluate(() => ['#pulse-five', '#pulse-seven'].map((s) => document.querySelector(`${s} .pulse-fill`).style.width));
  assert.deepEqual(widths, ['8%', '24%']);
});

test('shows the health score with the heaviest detractor', async () => {
  assert.match(await text('#pulse-health'), /82/);
  assert.match(await text('#pulse-health'), /CI red on polyframe/);
});

test('a source update from the companion re-renders', async () => {
  const next = structuredClone(SNAPSHOT);
  next.sources.burn.value.todayUsd = 41.5;
  await hud.push({ t: 'pulse', online: true, skew: 0, snapshot: next });
  assert.equal(await text('#pulse-today'), '$41.50');
});

test('airhub down shows the quiet offline line', async () => {
  await hud.push({ t: 'pulse', online: false, skew: 0, snapshot: SNAPSHOT });
  assert.match(await text('#w-pulse'), /airhub offline/);
  await hud.push({ t: 'pulse', online: true, skew: 0, snapshot: SNAPSHOT });
  assert.doesNotMatch(await text('#w-pulse'), /airhub offline/);
});

test('a missing source shows a placeholder, not a crash', async () => {
  await hud.push({ t: 'pulse', online: true, skew: 0, snapshot: { serverNow: NOW, sources: { burn: { value: null, at: null, stale: true, error: 'starting' } } } });
  assert.equal(await text('#pulse-today'), '–');
  await hud.push({ t: 'pulse', online: true, skew: 0, snapshot: SNAPSHOT });
});

test('a click on the panel body asks the companion to open the pulse page', async () => {
  await hud.click('#pulse-body');
  assert.ok(hud.sent.some((m) => m.t === 'pulse.open'), JSON.stringify(hud.sent.map((m) => m.t)));
});

test('the default spot overlaps none of the other default windows', async () => {
  const hits = await hud.evaluate(() => {
    const r = (id) => document.querySelector(`.win[data-win="${id}"]`).getBoundingClientRect();
    const p = r('pulse');
    return ['terminal', 'calendar', 'clock', 'todo', 'media', 'notifications'].filter((id) => {
      const o = r(id);
      return p.left < o.right && o.left < p.right && p.top < o.bottom && o.top < p.bottom;
    });
  });
  assert.deepEqual(hits, []);
});

test('the show_pulse setting hides the widget', async () => {
  await hud.evaluate(() => HUD.settings.set('show_pulse', false));
  assert.equal(await hud.evaluate(() => document.querySelector('#w-pulse').classList.contains('hidden')), true);
  await hud.evaluate(() => HUD.settings.reset('show_pulse'));
  assert.equal(await hud.evaluate(() => document.querySelector('#w-pulse').classList.contains('hidden')), false);
});

test('no page errors', () => { assert.deepEqual(hud.errors, []); });
