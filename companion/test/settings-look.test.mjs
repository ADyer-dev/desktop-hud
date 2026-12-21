// settings panel in a real browser (issue #9): "Look" comes first, and path settings offer the
// folders used before as one-click choices (a wallpaper page cannot open a native picker)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { open } from './harness.mjs';

let hud;
before(async () => {
  hud = await open({ state: { ui: { recentPaths: { background_folder: ['C:/walls/beach', 'D:/photos/city'] } } } });
  await hud.evaluate(() => HUD.settingsPanel.open());
});
after(() => hud?.close());

test('the first group is Look and holds the six look settings', async () => {
  const keys = await hud.evaluate(() => {
    const body = document.querySelector('.settings-body');
    const out = [];
    let inLook = false;
    for (const el of body.children) {
      if (el.matches('.settings-group')) { if (inLook) break; inLook = el.textContent === 'Look'; continue; }
      if (inLook && el.matches('.settings-row')) out.push(el.dataset.key);
    }
    return out;
  });
  assert.deepEqual(keys, ['background_folder', 'background_shuffle_minutes', 'background_blur', 'background_dim', 'panel_opacity', 'schemecolor']);
});

test('the folder row lists the recent folders; a click picks one and moves it to the top', async () => {
  const names = await hud.evaluate(() => [...document.querySelectorAll('.settings-recent[data-for="background_folder"] .settings-recent-btn')].map((b) => b.title));
  assert.deepEqual(names, ['C:/walls/beach', 'D:/photos/city']);
  await hud.click('.settings-recent[data-for="background_folder"] .settings-recent-btn:nth-of-type(2)');
  assert.equal(await hud.evaluate(() => HUD.props.background_folder), 'D:/photos/city');
  const ui = hud.sent.filter((m) => m.t === 'store.set' && m.key === 'ui').pop();
  assert.deepEqual(ui.value.recentPaths.background_folder, ['D:/photos/city', 'C:/walls/beach']);
  assert.equal(await hud.evaluate(() => document.querySelector('.settings-row[data-key="background_folder"] input').value), 'D:/photos/city');
});

test('a typed folder joins the recent list', async () => {
  await hud.evaluate(() => {
    const t = document.querySelector('.settings-row[data-key="background_folder"] input');
    t.value = 'E:/new/folder';
    t.dispatchEvent(new Event('change'));
  });
  // the save reaches the fake companion over the socket a moment later: wait for it, not the last one sent
  let ui;
  for (let i = 0; i < 100 && ui?.value.recentPaths.background_folder[0] !== 'E:/new/folder'; i++) {
    ui = hud.sent.filter((m) => m.t === 'store.set' && m.key === 'ui').pop();
    if (ui?.value.recentPaths.background_folder[0] !== 'E:/new/folder') await new Promise((r) => setTimeout(r, 30));
  }
  assert.equal(ui?.value.recentPaths.background_folder[0], 'E:/new/folder');
  const first = await hud.evaluate(() => document.querySelector('.settings-recent[data-for="background_folder"] .settings-recent-btn').title);
  assert.equal(first, 'E:/new/folder');
});

test('no errors in the page', () => {
  assert.deepEqual(hud.errors, []);
});
