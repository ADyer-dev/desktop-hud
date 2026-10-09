// per-widget settings sheets (issue #15) for terminal, now playing and notifications, and their
// panel states (issue #19).
// against the headless harness.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { open } from './harness.mjs';

const MIN = 60000;
const NOW = Date.now();

const NOTIFS = Array.from({ length: 12 }, (_, i) => ({
  id: `n${i}`, app: i % 3 === 0 ? 'Slack' : 'Discord', title: `message ${i}`, body: `body ${i}`, time: NOW - i * MIN, deep: false,
}));

const NOW_PLAYING = {
  active: true, id: 's1', app: 'Chrome', title: 'A song', artist: 'Someone', status: 'Playing', position: 10, duration: 200,
  sources: [
    { id: 's1', app: 'Chrome', title: 'A song', artist: 'Someone', status: 'Playing' },
    { id: 's2', app: 'SpotifyAB.SpotifyMusic_zpdnekdrzrea0!Spotify', title: 'Other', artist: 'X', status: 'Paused' },
  ],
};

let hud;
before(async () => {
  hud = await open({
    state: {
      terms: [{ id: 't1', title: 'MINGW64:/c/dev/project', profile: 'bash', popped: false }],
      notifs: NOTIFS, ui: { notifOpen: true }, nowPlaying: NOW_PLAYING,
    },
  });
});
after(() => hud?.close());
beforeEach(() => hud.evaluate(() => { HUD.widgets.closeSheet(); HUD.settingsPanel.close(); HUD.toast.clear(); }));

/**
 * Opens a widget's sheet and reads it: status state and text, and the setting rows' keys.
 *
 * @param {string} name - the widget
 * @returns {Promise<{state: string, text: string, rows: string[]}>} what the sheet shows
 */
const sheet = (name) => hud.evaluate((n) => {
  HUD.widgets.openSheet(n);
  const s = document.querySelector('#widget-sheet');
  return { state: s.querySelector('.sheet-status').dataset.state, text: s.querySelector('.sheet-status-text').textContent, rows: [...s.querySelectorAll('.settings-row')].map((r) => r.dataset.key) };
}, name);

/**
 * Sets one setting through the settings store, as a sheet row does.
 *
 * @param {string} key - the setting
 * @param {unknown} value - its new value
 * @returns {Promise<void>} resolves once the page applied it
 */
const set = (key, value) => hud.evaluate((k, v) => { HUD.settings.set(k, v); }, key, value);

/**
 * Drops one setting back to its default.
 *
 * @param {string} key - the setting
 * @returns {Promise<void>} resolves once the page applied it
 */
const reset = (key) => hud.evaluate((k) => { HUD.settings.reset(k); }, key);

/**
 * Reads the text of one element in the page.
 *
 * @param {string} sel - a css selector
 * @returns {Promise<string>} the trimmed textContent, '' when absent
 */
const text = (sel) => hud.evaluate((s) => document.querySelector(s)?.textContent.trim() || '', sel);

// ---------------------------------------------------------------- terminal

test('terminal sheet: sessions in the status line; shell, font, cursor and scrollback rows', async () => {
  const s = await sheet('terminal');
  assert.equal(s.state, 'ok');
  assert.match(s.text, /1 session/);
  assert.match(s.text, /bash/i);
  for (const k of ['terminal_shell', 'terminal_font_family', 'terminal_font_size', 'terminal_cursor', 'terminal_scrollback', 'terminal_hints']) assert.ok(s.rows.includes(k), `${k} in ${s.rows}`);
});

test('terminal: cursor style, font family and scrollback reach the live session', async () => {
  await set('terminal_cursor', 'bar');
  await set('terminal_font_family', 'Consolas');
  await set('terminal_scrollback', 2000);
  const o = await hud.evaluate(() => ({ cursor: HUD.terminal.option('cursorStyle'), font: HUD.terminal.option('fontFamily'), scroll: HUD.terminal.option('scrollback') }));
  assert.equal(o.cursor, 'bar');
  assert.match(o.font, /Consolas/);
  assert.equal(o.scroll, 2000);
  for (const k of ['terminal_cursor', 'terminal_font_family', 'terminal_scrollback']) await reset(k);
  assert.equal(await hud.evaluate(() => HUD.terminal.option('cursorStyle')), 'block');
});

test('the global panel leaves the three widgets\' settings to their sheets', async () => {
  await hud.evaluate(() => HUD.settingsPanel.open());
  const left = await hud.evaluate(() => ['terminal_font_size', 'terminal_hints', 'media_panel'].filter((k) => document.querySelector(`#settings .settings-row[data-key=${k}]`)));
  assert.deepEqual(left, []);
});

// ---------------------------------------------------------------- now playing

test('now playing sheet: source app in the status line; style, artwork and preferred source rows', async () => {
  const s = await sheet('media');
  assert.equal(s.state, 'ok');
  assert.match(s.text, /Chrome/);
  for (const k of ['media_panel', 'media_show_art', 'media_source']) assert.ok(s.rows.includes(k), `${k} in ${s.rows}`);
});

test('now playing: artwork off hides the art; a preferred source app is followed', async () => {
  await set('media_show_art', false);
  assert.equal(await hud.evaluate(() => document.querySelector('#w-media').classList.contains('no-art')), true);
  await reset('media_show_art');
  assert.equal(await hud.evaluate(() => document.querySelector('#w-media').classList.contains('no-art')), false);
  await set('media_source', 'spotify');
  await hud.waitFor(() => true);
  const follow = hud.sent.filter((m) => m.t === 'media.follow').at(-1);
  assert.deepEqual(follow && follow.id, 's2');
  await reset('media_source');
  assert.equal(hud.sent.filter((m) => m.t === 'media.follow').at(-1).id, undefined, 'no preference returns to the automatic pick');
});

// ---------------------------------------------------------------- notifications

test('notifications sheet: count and listener in the status line; mute list and most-shown rows', async () => {
  const s = await sheet('notifications');
  assert.equal(s.state, 'ok');
  assert.match(s.text, /12 shown/);
  for (const k of ['notif_mute', 'notif_max']) assert.ok(s.rows.includes(k), `${k} in ${s.rows}`);
});

test('notifications: muted apps and the most-shown cap filter the list', async () => {
  const rows = () => hud.evaluate(() => [...document.querySelectorAll('#notif-list .notif')].map((r) => r.querySelector('.notif-app').textContent));
  await set('notif_mute', 'slack, Edge');
  assert.ok((await rows()).every((a) => a !== 'Slack'));
  assert.equal((await rows()).length, 8);
  await set('notif_max', 3);
  assert.equal((await rows()).length, 3);
  await reset('notif_mute');
  await reset('notif_max');
  assert.equal((await rows()).length, 12);
});

test('notifications: Clear offers Undo in a toast, and Undo brings the list back', async () => {
  await hud.click('#notif-clear');
  assert.equal(await hud.evaluate(() => document.querySelectorAll('#notif-list .notif').length), 0);
  assert.match(await text('#toasts .toast-text'), /cleared/i);
  await hud.click('#toasts .toast-undo');
  assert.equal(await hud.evaluate(() => document.querySelectorAll('#notif-list .notif').length), 12);
  assert.equal(hud.sent.filter((m) => m.t === 'store.set' && m.key === 'notifClearedAt').at(-1).value, 0);
});

test('no page errors', () => { assert.deepEqual(hud.errors, []); });

// ---------------------------------------------------------------- terminal: default shell, reconnecting

test('a new terminal uses the default shell setting; a companion drop shows "reconnecting" over the terminal', async () => {
  const other = await open({ state: { settings: { terminal_shell: 'powershell' } } });
  try {
    const create = await other.waitFor(() => true).then(() => other.sent.find((m) => m.t === 'term.create'));
    assert.equal(create && create.profile, 'powershell');
    const overlay = () => other.evaluate(() => { const o = document.querySelector('#term-offline'); return !!o && !o.classList.contains('hidden') ? o.textContent : ''; });
    assert.equal(await overlay(), '');
    await other.drop();
    await other.waitFor(() => { const o = document.querySelector('#term-offline'); return !!o && !o.classList.contains('hidden'); });
    assert.match(await overlay(), /reconnecting/i);
    await other.waitFor(() => HUD.isConnected() && document.querySelector('#term-offline').classList.contains('hidden'), { timeout: 8000 });
    assert.deepEqual(other.errors, []);
  } finally { await other.close(); }
});
