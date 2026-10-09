// widget foundation in a real browser (issue #11): every widget has a right-click menu (Settings,
// Minimize, Reset position, Hide), minimizes to a round button that restores on click, and opens
// a settings sheet with a status line. Runs in desktop mode, where a right-click on empty space
// asks HudHost for the windows desktop menu: a widget's right-click must never do that.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { open } from './harness.mjs';

let hud;
before(async () => {
  hud = await open({ query: '?host=desktop', state: { ui: { notifOpen: true }, layout: { _v: 4 } } });
  await hud.evaluate(() => { window.__posted = []; window.chrome = window.chrome || {}; window.chrome.webview = { postMessage: (m) => window.__posted.push(m) }; });
});
after(() => hud?.close());
beforeEach(() => hud.evaluate(() => { HUD.widgets.closeMenu(); HUD.widgets.closeSheet(); HUD.settingsPanel.close(); HUD.toast.clear(); window.__posted = []; }));

/**
 * Reads the open context menu: which widget it is for and its item labels.
 *
 * @returns {Promise<{widget: string, items: string[]}|null>} null while no menu is open
 */
const menu = () => hud.evaluate(() => {
  const m = document.querySelector('#widget-menu');
  if (!m || m.classList.contains('hidden')) return null;
  return { widget: m.dataset.widget, items: [...m.querySelectorAll('[role=menuitem]')].map((b) => b.textContent.trim()) };
});

/**
 * Returns the newest layout the page saved to the companion store.
 *
 * @returns {Record<string, unknown>|undefined} the layout value
 */
const savedLayout = () => hud.sent.filter((m) => m.t === 'store.set' && m.key === 'layout').at(-1)?.value;

test('every window but the settings cog is a registered widget with a title and an icon', async () => {
  const r = await hud.evaluate(() => ({
    wins: [...document.querySelectorAll('.win[data-win]')].map((w) => w.dataset.win).filter((n) => n !== 'settings').sort(),
    defs: HUD.widgets.list().map((d) => ({ name: d.name, title: d.title, icon: typeof d.icon === 'string' && d.icon.length > 0 })),
  }));
  assert.deepEqual(r.defs.map((d) => d.name).filter((n) => r.wins.includes(n)).sort(), r.wins);
  for (const d of r.defs) assert.ok(d.title && d.icon, JSON.stringify(d));
  for (const n of ['todo', 'wallpaper']) assert.ok(r.defs.some((d) => d.name === n), `${n} is registered`);
  assert.equal(await hud.evaluate(() => HUD.widgets.get('settings')), null, 'the cog is the settings opener, not a widget');
});

test('a window nobody registered still gets a widget, titled from its bar', async () => {
  const def = await hud.evaluate(() => {
    const s = document.createElement('section');
    s.className = 'win'; s.dataset.win = 'later'; s.id = 'w-later';
    s.innerHTML = '<header class="win-bar"><span class="win-title">Later widget</span></header><div class="win-body"></div>';
    document.querySelector('#hud').append(s);
    const d = HUD.widgets.get('later');
    s.remove();
    return d && { title: d.title, icon: !!d.icon, showKey: d.showKey };
  });
  assert.deepEqual(def, { title: 'Later widget', icon: true, showKey: 'show_later' });
});

test('a right-click on a widget opens its menu and never the desktop menu', async () => {
  await hud.rightClick('#w-todo .win-body');
  assert.deepEqual(await menu(), { widget: 'todo', items: ['Settings\u2026', 'Minimize', 'Reset position', 'Hide widget'] });
  assert.deepEqual(await hud.evaluate(() => window.__posted), []);
});

test('a right-click on empty space still asks for the desktop menu, and closes a widget menu', async () => {
  await hud.rightClick('#w-todo .win-body');
  await hud.rightClick({ x: 960, y: 700 });
  assert.equal(await menu(), null);
  assert.equal(await hud.evaluate(() => window.__posted.length), 1);
});

test('a right-click on the menu itself is not empty space', async () => {
  await hud.rightClick('#w-todo .win-body');
  await hud.rightClick('#widget-menu [role=menuitem]');
  assert.deepEqual(await hud.evaluate(() => window.__posted), []);
});

test('Esc closes the menu; a click elsewhere closes it too', async () => {
  await hud.rightClick('#w-calendar .win-body');
  await hud.press('Escape', { vk: 27 });
  assert.equal(await menu(), null);
  await hud.rightClick('#w-calendar .win-body');
  await hud.click('#w-todo .win-bar');
  assert.equal(await menu(), null);
});

test('Shift+F10 opens the focused widget\'s menu; arrows move between items; Esc closes', async () => {
  await hud.click('#w-todo .win-bar');
  await hud.press('F10', { vk: 121, shift: true });
  assert.equal((await menu())?.widget, 'todo');
  const focused = () => hud.evaluate(() => document.activeElement?.dataset.action);
  assert.equal(await focused(), 'settings');
  await hud.press('ArrowDown', { vk: 40 });
  assert.equal(await focused(), 'minimize');
  await hud.press('End', { vk: 35 });
  assert.equal(await focused(), 'hide');
  await hud.press('Escape', { vk: 27 });
  assert.equal(await menu(), null);
  assert.deepEqual(await hud.evaluate(() => window.__posted), [], 'the keyboard never reaches the desktop menu');
});

test('the context-menu key opens it too', async () => {
  await hud.click('#w-todo .win-bar');
  await hud.press('ContextMenu', { vk: 93 });
  assert.equal((await menu())?.widget, 'todo');
});

test('relayed keys (wallpaper engine): Shift+F10 opens the menu, arrows and Enter pick, Esc closes', async () => {
  await hud.click('#w-calendar .win-bar');
  await hud.key(121, { shift: true });
  assert.equal((await menu())?.widget, 'calendar');
  await hud.key(27);
  assert.equal(await menu(), null);
  await hud.key(93);
  assert.equal((await menu())?.widget, 'calendar');
  await hud.key(40); // minimize
  await hud.key(40); // reset position
  await hud.key(13);
  assert.equal(await menu(), null);
  assert.equal(await hud.evaluate(() => document.querySelector('#w-calendar').classList.contains('minimized')), false);
});

test('Minimize turns a widget into a round button; a click on it restores; the layout keeps the state', async () => {
  await hud.rightClick('#w-todo .win-body');
  await hud.click('#widget-menu [data-action=minimize]');
  const r = await hud.evaluate(() => {
    const w = document.querySelector('#w-todo'), b = w.querySelector('.win-min-icon').getBoundingClientRect();
    return { min: w.classList.contains('minimized'), w: Math.round(b.width), h: Math.round(b.height), round: getComputedStyle(w.querySelector('.win-min-icon')).borderRadius };
  });
  assert.deepEqual(r, { min: true, w: 34, h: 34, round: '50%' });
  assert.equal(savedLayout()._min.todo, true);
  await hud.rightClick('#w-todo .win-min-icon');
  assert.ok((await menu()).items.includes('Restore'), 'a minimized widget offers Restore');
  await hud.press('Escape', { vk: 27 });
  await hud.click('#w-todo .win-min-icon');
  assert.equal(await hud.evaluate(() => document.querySelector('#w-todo').classList.contains('minimized')), false);
  assert.ok(!savedLayout()._min.todo);
});

test('the bar\'s minimize button minimizes a framed widget; the clock minimizes from its hover button', async () => {
  await hud.click('#w-calendar .win-min');
  assert.equal(await hud.evaluate(() => document.querySelector('#w-calendar').classList.contains('minimized')), true);
  await hud.click('#w-calendar .win-min-icon');
  await hud.click('#w-clock .win-min-float');
  assert.equal(await hud.evaluate(() => document.querySelector('#w-clock').classList.contains('minimized')), true);
  await hud.click('#w-clock .win-min-icon');
  assert.equal(await hud.evaluate(() => document.querySelector('#w-clock').classList.contains('minimized')), false);
});

test('a widget saved as minimized starts as a button', async () => {
  const other = await open({ state: { layout: { _v: 4, _min: { todo: true } } } });
  try {
    assert.equal(await other.evaluate(() => document.querySelector('#w-todo').classList.contains('minimized')), true);
    assert.deepEqual(other.errors, []);
  } finally { await other.close(); }
});

test('notifications minimizes to its own bell, not a second button', async () => {
  await hud.rightClick('#w-notifications .win-body');
  await hud.click('#widget-menu [data-action=minimize]');
  const r = await hud.evaluate(() => { const w = document.querySelector('#w-notifications'); return { collapsed: w.classList.contains('collapsed'), minimized: w.classList.contains('minimized'), icon: !!w.querySelector('.win-min-icon') }; });
  assert.deepEqual(r, { collapsed: true, minimized: false, icon: false });
  const ui = hud.sent.filter((m) => m.t === 'store.set' && m.key === 'ui').at(-1).value;
  assert.equal(ui.notifOpen, false);
  await hud.click('#notif-icon');
});

test('Reset position puts a moved widget back at its default spot', async () => {
  const before = await hud.evaluate(() => document.querySelector('#w-todo').getBoundingClientRect().top);
  await hud.push({ t: 'store', key: 'layout', value: { ...(savedLayout() || { _v: 4 }), todo: { x: 0.4, y: 0.4, w: 0.2, h: 0.25 } } });
  assert.notEqual(await hud.evaluate(() => document.querySelector('#w-todo').getBoundingClientRect().top), before);
  await hud.rightClick('#w-todo .win-body');
  await hud.click('#widget-menu [data-action=reset]');
  assert.equal(savedLayout().todo, undefined);
  assert.equal(await hud.evaluate(() => document.querySelector('#w-todo').getBoundingClientRect().top), before);
});

test('Hide widget hides it, says so in a toast, and Undo brings it back', async () => {
  await hud.rightClick('#w-calendar .win-body');
  await hud.click('#widget-menu [data-action=hide]');
  assert.equal(await hud.evaluate(() => document.querySelector('#w-calendar').classList.contains('hidden')), true);
  assert.equal(await hud.evaluate(() => HUD.props.show_calendar), false);
  assert.match(await hud.evaluate(() => document.querySelector('#toasts .toast-text').textContent), /Calendar hidden/);
  await hud.click('#toasts .toast-undo');
  assert.equal(await hud.evaluate(() => HUD.props.show_calendar), true);
  assert.equal(await hud.evaluate(() => document.querySelector('#w-calendar').classList.contains('hidden')), false);
});

test('Settings\u2026 opens the clock sheet: status line first, then its own settings, saved through the settings store', async () => {
  await hud.rightClick('#w-clock');
  await hud.click('#widget-menu [data-action=settings]');
  const sheet = await hud.evaluate(() => {
    const s = document.querySelector('#widget-sheet');
    const body = s.querySelector('.sheet-body');
    return {
      open: !s.classList.contains('hidden'), widget: s.dataset.widget, title: s.querySelector('.win-title').textContent,
      first: body.firstElementChild.className, state: s.querySelector('.sheet-status').dataset.state,
      text: s.querySelector('.sheet-status-text').textContent, rows: [...s.querySelectorAll('.settings-row')].map((r) => r.dataset.key),
    };
  });
  assert.equal(sheet.open, true);
  assert.equal(sheet.widget, 'clock');
  assert.equal(sheet.title, 'Clock');
  assert.match(sheet.first, /sheet-status/);
  assert.equal(sheet.state, 'ok');
  assert.ok(sheet.text.length > 0);
  assert.deepEqual(sheet.rows, ['clock_24h', 'clock_seconds']);
  await hud.click('#widget-sheet .settings-row[data-key=clock_24h] .settings-switch-wrap');
  assert.equal(await hud.evaluate(() => HUD.props.clock_24h), true);
  assert.equal(hud.sent.filter((m) => m.t === 'store.set' && m.key === 'settings').at(-1).value.clock_24h, true);
  assert.match(await hud.evaluate(() => document.querySelector('#clock-time').textContent), /^\d\d:\d\d$/);
  await hud.press('Escape', { vk: 27 });
  assert.equal(await hud.evaluate(() => document.querySelector('#widget-sheet').classList.contains('hidden')), true);
});

test('relayed Esc closes the sheet', async () => {
  await hud.evaluate(() => HUD.widgets.openSheet('clock'));
  await hud.key(27);
  assert.equal(await hud.evaluate(() => document.querySelector('#widget-sheet').classList.contains('hidden')), true);
});

test('every widget\'s sheet has a status line', async () => {
  await hud.evaluate(() => HUD.widgets.openSheet('notifications'));
  const s = await hud.evaluate(() => ({ state: document.querySelector('#widget-sheet .sheet-status').dataset.state, text: document.querySelector('#widget-sheet .sheet-status-text').textContent }));
  assert.ok(['ok', 'warn', 'off'].includes(s.state), s.state);
  assert.ok(s.text.trim().length > 0, 'the status line has text');
});

test('the global settings panel leaves the clock settings to its sheet and links to every widget sheet', async () => {
  await hud.evaluate(() => HUD.settingsPanel.open());
  assert.equal(await hud.evaluate(() => !!document.querySelector('#settings .settings-row[data-key=clock_24h]')), false);
  assert.equal(await hud.evaluate(() => !!document.querySelector('#settings .settings-row[data-key=show_todo] .settings-sheet-btn')), true);
  await hud.evaluate(() => document.querySelector('#settings .settings-row[data-key=show_clock]').scrollIntoView({ block: 'center' }));
  await hud.click('#settings .settings-row[data-key=show_clock] .settings-sheet-btn');
  assert.equal(await hud.evaluate(() => document.querySelector('#settings').classList.contains('hidden')), true);
  assert.equal(await hud.evaluate(() => document.querySelector('#widget-sheet').dataset.widget), 'clock');
});

test('readConfig / writeConfig talk to the companion\'s /widget-config route with the token', async () => {
  const seen = [];
  const other = await open({
    routes: {
      /**
       * Stands in for the companion route: records the call, answers with masked values.
       *
       * @param {URL} url - the request url
       * @param {import('node:http').ServerResponse} res - the response
       * @param {import('node:http').IncomingMessage} req - the request
       * @returns {void}
       */
      '/widget-config/calendar': (url, res, req) => {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
          seen.push({ method: req.method, token: req.headers['x-hud-token'], urlToken: url.searchParams.get('token'), type: req.headers['content-type'] || '', body });
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ section: 'calendar', values: { icsUrls: { set: true }, refreshMinutes: 10 } }));
        });
      },
      /**
       * Stands in for a refused write.
       *
       * @param {URL} url - the request url
       * @param {import('node:http').ServerResponse} res - the response
       * @returns {void}
       */
      '/widget-config/github': (url, res) => { res.writeHead(400, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: 'token must be a string' })); },
    },
  });
  try {
    assert.deepEqual(await other.evaluate(() => HUD.widgets.readConfig('calendar')), { icsUrls: { set: true }, refreshMinutes: 10 });
    await other.evaluate(() => HUD.widgets.writeConfig('calendar', { refreshMinutes: 20 }));
    assert.deepEqual(seen.map((s) => s.method), ['GET', 'PUT']);
    assert.deepEqual(seen.map((s) => s.token), ['harness', 'harness']);
    assert.deepEqual(seen.map((s) => s.urlToken), [null, null], 'the token never sits in the url');
    assert.match(seen[1].type, /application\/json/);
    assert.deepEqual(JSON.parse(seen[1].body), { refreshMinutes: 20 });
    assert.equal(await other.evaluate(() => HUD.widgets.writeConfig('github', { token: 5 }).then(() => 'ok', (e) => e.message)), 'token must be a string');
  } finally { await other.close(); }
});

test('no errors in the page', () => {
  assert.deepEqual(hud.errors, []);
});
