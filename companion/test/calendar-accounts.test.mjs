// calendar accounts in a real browser (issue #13): the calendar's settings sheet lists its
// sources (name, color, on/off, a masked secret address), adds, replaces, tests and removes them
// (Remove with Undo), and the status line says how many calendars synced and when, or the error.
// the page never holds a saved address: the fake companion route below only ever answers { set }.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { open } from './harness.mjs';

const NEW_URL = 'https://calendar.google.com/calendar/ical/x/private-TYPEDSECRET/basic.ics';
let stored = [];
const puts = [];
let testReply = { ok: true, count: 12 };
/** @type {Promise<void>|null} while set, GET replies wait for it (a slow companion) */
let holdGet = null;

/**
 * Builds the two saved sources every test starts from, as the companion masks them.
 *
 * @returns {Array<Record<string, unknown>>} masked sources
 */
const seed = () => [
  { id: 'cal-1', name: 'Google Calendar', color: '#7aa2f7', enabled: true, url: { set: true } },
  { id: 'work', name: 'Work', color: '#f7768e', enabled: false, url: { set: true } },
];

/**
 * Stands in for GET and PUT /widget-config/calendar: records PUT bodies and masks addresses.
 *
 * @param {URL} url - the request url
 * @param {import('node:http').ServerResponse} res - the response
 * @param {import('node:http').IncomingMessage} req - the request
 * @returns {void}
 */
function route(url, res, req) {
  let body = '';
  req.on('data', /** @param {Buffer} c - a chunk @returns {void} */ (c) => { body += c; });
  req.on('end', /** @returns {Promise<void>} */ async () => {
    if (req.method === 'GET' && holdGet) await holdGet;
    if (req.method === 'PUT') {
      const patch = JSON.parse(body);
      puts.push(patch);
      if (Array.isArray(patch.sources)) {
        stored = patch.sources.map((s, i) => ({
          id: s.id || `cal-new${i}`, name: s.name || 'Calendar', color: s.color || '#7aa2f7', enabled: s.enabled !== false, url: { set: true },
        }));
      }
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ section: 'calendar', values: { icsUrls: { set: false }, refreshMinutes: 10, sources: stored } }));
  });
}

const tomorrow = new Date(); tomorrow.setDate(tomorrow.getDate() + 1); tomorrow.setHours(10, 0, 0, 0);
let hud;
before(async () => {
  hud = await open({
    state: {
      calendarConfigured: true,
      calendarStatus: { total: 2, enabled: 1, lastSync: Date.now() - 3 * 60000, syncing: false, errors: [] },
      events: [{ id: 'cal-1/a@x', title: 'Dentist', location: '', start: tomorrow.getTime(), end: tomorrow.getTime() + 3600000, allDay: false, meet: '', source: 'cal-1', color: '#ff0000' }],
    },
    routes: { '/widget-config/calendar': route },
    handlers: { 'cal.test': /** @returns {object} the canned test reply */ () => ({ t: 'cal.tested', ...testReply }) },
  });
});
after(() => hud?.close());
beforeEach(async () => {
  stored = seed();
  puts.length = 0;
  testReply = { ok: true, count: 12 };
  await hud.evaluate(() => { HUD.widgets.closeSheet(); HUD.toast.clear(); });
});

/**
 * Opens the calendar sheet and waits until its account rows are drawn.
 *
 * @returns {Promise<void>} resolves once the rows show
 */
async function openSheet() {
  await hud.evaluate(() => HUD.widgets.openSheet('calendar'));
  await hud.waitFor(() => document.querySelectorAll('#widget-sheet .cal-src[data-id]:not(.draft)').length > 0);
}

/**
 * Reads the account rows of the open sheet.
 *
 * @returns {Promise<Array<{id: string, name: string, color: string, on: boolean, set: boolean, editing: boolean}>>} one entry per row
 */
const rows = () => hud.evaluate(() => [...document.querySelectorAll('#widget-sheet .cal-src')].map((r) => ({
  id: r.dataset.id, name: r.querySelector('.cal-src-name').value, color: r.querySelector('.cal-src-color').value,
  on: r.querySelector('.cal-src-on').checked, set: !!r.querySelector('.cal-src-set'), editing: !!r.querySelector('.cal-src-url'),
})));

/**
 * Waits for the n-th PUT the sheet sends.
 *
 * @param {number} n - how many PUTs to wait for
 * @returns {Promise<Record<string, unknown>>} the newest PUT body
 */
async function waitPut(n) {
  for (let i = 0; i < 100 && puts.length < n; i++) await new Promise((r) => setTimeout(r, 30));
  assert.equal(puts.length, n, `expected ${n} PUT(s)`);
  await new Promise((r) => setTimeout(r, 60)); // the reply re-renders the rows
  return puts[n - 1];
}

test('the sheet lists each calendar with its name, color, switch and a masked address', async () => {
  await openSheet();
  assert.deepEqual(await rows(), [
    { id: 'cal-1', name: 'Google Calendar', color: '#7aa2f7', on: true, set: true, editing: false },
    { id: 'work', name: 'Work', color: '#f7768e', on: false, set: true, editing: false },
  ]);
  const help = await hud.evaluate(() => document.querySelector('#widget-sheet .cal-help').textContent);
  for (const w of ['Google', 'Outlook', 'iCloud', 'Secret address']) assert.ok(help.includes(w), `help mentions ${w}`);
});

test('the status line says how many calendars synced and when, or the error', async () => {
  await openSheet();
  const line = () => hud.evaluate(() => ({ state: document.querySelector('#widget-sheet .sheet-status').dataset.state, text: document.querySelector('#widget-sheet .sheet-status-text').textContent }));
  assert.deepEqual(await line(), { state: 'ok', text: '1 calendar, last sync 3m ago' });
  await hud.push({ t: 'calendar.status', status: { total: 2, enabled: 2, lastSync: Date.now(), syncing: false, errors: [{ id: 'work', name: 'Work', error: 'No calendar at that address (HTTP 404).' }] } });
  await hud.waitFor(() => document.querySelector('#widget-sheet .sheet-status').dataset.state === 'warn', { timeout: 2000 });
  assert.match((await line()).text, /^Work: No calendar at that address \(HTTP 404\)\.$/);
  await hud.push({ t: 'calendar.status', status: { total: 2, enabled: 2, lastSync: Date.now() - 1000, syncing: false, errors: [] } });
  await hud.waitFor(() => document.querySelector('#widget-sheet .sheet-status').dataset.state === 'ok', { timeout: 2000 });
  assert.equal((await line()).text, '2 calendars, last sync just now');
});

test('Replace takes a new address; the save sends it once and the row goes back to "set"', async () => {
  await openSheet();
  await hud.click('#widget-sheet .cal-src[data-id="cal-1"] .cal-src-replace');
  assert.equal((await rows())[0].editing, true);
  await hud.evaluate((u) => { document.querySelector('#widget-sheet .cal-src[data-id="cal-1"] .cal-src-url').value = u; }, NEW_URL);
  await hud.click('#widget-sheet .cal-src[data-id="cal-1"] .cal-src-save');
  const body = await waitPut(1);
  assert.deepEqual(body.sources.map((s) => [s.id, s.url]), [['cal-1', NEW_URL], ['work', { set: true }]]);
  assert.deepEqual((await rows()).map((r) => [r.set, r.editing]), [[true, false], [true, false]]);
  assert.equal(await hud.evaluate(() => document.querySelector('#widget-sheet').innerHTML.includes('TYPEDSECRET')), false);
});

test('Add makes a new row; its save sends the new address and keeps the others masked', async () => {
  await openSheet();
  await hud.click('#widget-sheet .cal-add');
  const draft = '#widget-sheet .cal-src.draft';
  assert.equal(await hud.evaluate((s) => !!document.querySelector(`${s} .cal-src-url`), draft), true);
  await hud.evaluate((s, u) => { document.querySelector(`${s} .cal-src-name`).value = 'Team'; document.querySelector(`${s} .cal-src-url`).value = u; }, draft, NEW_URL);
  await hud.click(`${draft} .cal-src-save`);
  const body = await waitPut(1);
  assert.equal(body.sources.length, 3);
  assert.deepEqual(body.sources.slice(0, 2).map((s) => s.url), [{ set: true }, { set: true }]);
  assert.equal(body.sources[2].name, 'Team');
  assert.equal(body.sources[2].url, NEW_URL);
  assert.equal(body.sources[2].id, undefined, 'the companion gives a new source its id');
  assert.equal((await rows()).length, 3);
  assert.equal(await hud.evaluate(() => !!document.querySelector('#widget-sheet .cal-src.draft')), false);
});

test('the switch and the name save at once', async () => {
  await openSheet();
  await hud.click('#widget-sheet .cal-src[data-id="work"] .settings-switch-wrap');
  let body = await waitPut(1);
  assert.equal(body.sources.find((s) => s.id === 'work').enabled, true);
  await hud.evaluate(() => { const t = document.querySelector('#widget-sheet .cal-src[data-id="cal-1"] .cal-src-name'); t.value = 'Personal'; t.dispatchEvent(new Event('change')); });
  body = await waitPut(2);
  assert.equal(body.sources.find((s) => s.id === 'cal-1').name, 'Personal');
});

test('a reopened sheet waits for the companion list instead of drawing the last one', async () => {
  await openSheet();
  await hud.evaluate(() => HUD.widgets.closeSheet());
  stored = [seed()[0]];
  /** @type {() => void} */
  let release = () => {};
  holdGet = new Promise((r) => { release = r; });
  try {
    await hud.evaluate(() => HUD.widgets.openSheet('calendar'));
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(await hud.evaluate(() => document.querySelectorAll('#widget-sheet .cal-src').length), 0, 'no rows from the last opening');
  } finally {
    release();
    holdGet = null;
  }
  await hud.waitFor(() => document.querySelectorAll('#widget-sheet .cal-src[data-id]').length === 1);
});

test('Remove hides the row and offers Undo; Undo brings it back without a save', async () => {
  await openSheet();
  await hud.click('#widget-sheet .cal-src[data-id="work"] .cal-src-remove');
  assert.deepEqual((await rows()).map((r) => r.id), ['cal-1']);
  assert.match(await hud.evaluate(() => document.querySelector('#toasts .toast-text').textContent), /Work removed/);
  await hud.click('#toasts .toast-undo');
  assert.deepEqual((await rows()).map((r) => r.id), ['cal-1', 'work']);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(puts.length, 0);
});

test('Remove saves once its toast leaves without Undo', async () => {
  await openSheet();
  await hud.click('#widget-sheet .cal-src[data-id="work"] .cal-src-remove');
  assert.equal(puts.length, 0, 'nothing is removed while Undo is still offered');
  await hud.click('#toasts .toast-close');
  const body = await waitPut(1);
  assert.deepEqual(body.sources.map((s) => s.id), ['cal-1']);
  assert.deepEqual((await rows()).map((r) => r.id), ['cal-1']);
});

test('a Remove whose toast leaves while the sheet reloads is still saved', async () => {
  await openSheet();
  await hud.click('#widget-sheet .cal-src[data-id="work"] .cal-src-remove');
  await hud.evaluate(() => HUD.widgets.closeSheet());
  /** @type {() => void} */
  let release = () => {};
  holdGet = new Promise((r) => { release = r; });
  try {
    await hud.evaluate(() => HUD.widgets.openSheet('calendar'));
    await hud.click('#toasts .toast-close');
  } finally {
    release();
    holdGet = null;
  }
  const body = await waitPut(1);
  assert.deepEqual(body.sources.map((s) => s.id), ['cal-1']);
});

test('Test reads a saved calendar by id and reports its event count', async () => {
  await openSheet();
  await hud.click('#widget-sheet .cal-src[data-id="cal-1"] .cal-src-test');
  await hud.waitFor(() => document.querySelector('#toasts .toast'));
  assert.deepEqual(hud.sent.filter((m) => m.t === 'cal.test').at(-1), { t: 'cal.test', id: 'cal-1', reqId: hud.sent.filter((m) => m.t === 'cal.test').at(-1).reqId });
  assert.match(await hud.evaluate(() => document.querySelector('#toasts .toast-text').textContent), /Google Calendar.*12 events/);
});

test('Test of a typed address sends it once; a failure is an error toast with the plain reason', async () => {
  testReply = { ok: false, error: 'The calendar refused access (HTTP 403). The secret address may have been reset; copy it again.' };
  await openSheet();
  await hud.click('#widget-sheet .cal-add');
  await hud.evaluate((u) => { document.querySelector('#widget-sheet .cal-src.draft .cal-src-url').value = u; }, NEW_URL);
  await hud.click('#widget-sheet .cal-src.draft .cal-src-test');
  await hud.waitFor(() => document.querySelector('#toasts .toast[data-kind="error"]'));
  assert.equal(hud.sent.filter((m) => m.t === 'cal.test').at(-1).url, NEW_URL);
  assert.match(await hud.evaluate(() => document.querySelector('#toasts .toast-reason').textContent), /refused access/);
});

test('events show their calendar\'s color', async () => {
  const c = await hud.evaluate(() => {
    const row = [...document.querySelectorAll('#cal-agenda .agenda-item')].find((r) => r.textContent.includes('Dentist'));
    return row && getComputedStyle(row).getPropertyValue('--cal-color').trim();
  });
  assert.equal(c, '#ff0000');
});

test('no errors in the page', () => {
  assert.deepEqual(hud.errors, []);
});
