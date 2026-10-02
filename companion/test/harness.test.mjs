// the harness itself: push resolves only after the page confirms it handled the message. a fixed
// sleep raced the socket delivery whenever parallel test runs loaded the machine.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { open } from './harness.mjs';

let hud;
before(async () => { hud = await open({ state: { decide: { online: true, count: 1, items: [] } } }); });
after(() => hud?.close());

test('push resolves only after the page acknowledged that exact push', async () => {
  await hud.push({ t: 'decide', online: true, count: 7, items: [] });
  const first = await hud.evaluate(() => window.__hudSync);
  await hud.push({ t: 'decide', online: true, count: 8, items: [] });
  assert.equal(await hud.evaluate(() => window.__hudSync), first + 1);
  assert.equal(await hud.evaluate(() => document.querySelector('#decide-count').textContent.trim()), '8');
});

test('the sync marker survives a dropped socket and the page reconnecting', async () => {
  await hud.drop();
  await hud.waitFor(() => HUD.isConnected());
  await hud.push({ t: 'decide', online: true, count: 9, items: [] });
  assert.equal(await hud.evaluate(() => document.querySelector('#decide-count').textContent.trim()), '9');
});
