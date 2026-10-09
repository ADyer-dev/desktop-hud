// the harness itself: push resolves only after the page confirms it handled the message. a fixed
// sleep raced the socket delivery whenever parallel test runs loaded the machine.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { open } from './harness.mjs';

/**
 * Builds a notifications push with a chosen number of items.
 *
 * @param {number} n - how many notifications
 * @returns {{t: string, items: object[]}} the message the companion broadcasts
 */
const notifs = (n) => ({ t: 'notifs', items: Array.from({ length: n }, (_, i) => ({ id: `n${i}`, app: 'Slack', title: `m${i}`, body: '', time: Date.now(), deep: false })) });

let hud;
before(async () => { hud = await open({ state: { ui: { notifOpen: true } } }); });
after(() => hud?.close());

test('push resolves only after the page acknowledged that exact push', async () => {
  await hud.push(notifs(7));
  const first = await hud.evaluate(() => window.__hudSync);
  await hud.push(notifs(8));
  assert.equal(await hud.evaluate(() => window.__hudSync), first + 1);
  assert.equal(await hud.evaluate(() => document.querySelector('#notif-count').textContent.trim()), '8');
});

test('the sync marker survives a dropped socket and the page reconnecting', async () => {
  await hud.drop();
  await hud.waitFor(() => HUD.isConnected());
  await hud.push(notifs(9));
  assert.equal(await hud.evaluate(() => document.querySelector('#notif-count').textContent.trim()), '9');
});
