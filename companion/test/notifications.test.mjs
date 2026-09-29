// notifications widget: the list scrolls by wheel and by relayed keys (issue #38)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { open } from './harness.mjs';

// enough toasts to overflow the default panel height several times over
const notifs = Array.from({ length: 30 }, (_, i) => ({
  id: `n${i}`, app: i % 2 ? 'Slack' : 'Discord', title: `message ${i}`, body: `body of message ${i}`, time: Date.now() - i * 60000, deep: i % 2 === 1,
}));

let hud;
before(async () => { hud = await open({ state: { notifs, ui: { notifOpen: true } } }); });
after(() => hud?.close());

const scrollTop = () => hud.evaluate(() => document.querySelector('#notif-list').scrollTop);
const reset = () => hud.evaluate(() => { document.querySelector('#notif-list').scrollTop = 0; });

test('list overflows its panel', async () => {
  const [sh, ch] = await hud.evaluate(() => { const l = document.querySelector('#notif-list'); return [l.scrollHeight, l.clientHeight]; });
  assert.ok(sh > ch * 2, `scrollHeight ${sh} vs clientHeight ${ch}`);
});

test('wheel over a notification scrolls the list', async () => {
  await reset();
  assert.equal(await hud.wheel('#notif-list .notif:nth-child(2)', 300), true, 'hud wheel handler took the event');
  assert.ok(await scrollTop() > 0);
});

test('wheel over the title bar scrolls the list', async () => {
  await reset();
  assert.equal(await hud.wheel('#w-notifications .win-title', 300), true);
  assert.ok(await scrollTop() > 0);
});

test('relayed pgdn / pgup page the list', async () => {
  await reset();
  await hud.click('#w-notifications .win-title'); // mousedown hands the widget the keyboard
  const page = await hud.evaluate(() => document.querySelector('#notif-list').clientHeight);
  await hud.key(34);
  const down = await scrollTop();
  assert.ok(down > page * 0.5, `pgdn moved ${down}px, page is ${page}px`);
  await hud.key(33);
  assert.ok(await scrollTop() < down);
});

test('relayed pgdn moves the selection with the page', async () => {
  await hud.key(36); // home: first row
  await hud.key(34);
  const sel = await hud.evaluate(() => document.querySelector('#notif-list .notif.sel')?.dataset.id);
  assert.ok(sel && sel !== 'n0', `selection after pgdn: ${sel}`);
});
