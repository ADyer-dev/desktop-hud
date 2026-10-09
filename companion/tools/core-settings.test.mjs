// unit tests for the settings layers in wallpaper/js/core.js: a setting defined after load (a
// widget's own setting, registered by widgets.js after settings.js loaded) still gets the value
// saved in localStorage, so the copy pushed to the companion on connect does not drop it.
//   node --test companion/tools/core-settings.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const JS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'wallpaper', 'js');

/**
 * Loads host-detect.js and core.js in a vm context with a stub localStorage.
 *
 * @param {Record<string, unknown>} saved - the overrides saved in localStorage
 * @returns {object} HUD
 */
function loadCore(saved) {
  const store = { 'hud.settings': JSON.stringify(saved) };
  const localStorage = { getItem: (k) => store[k] ?? null, setItem: (k, v) => { store[k] = v; } };
  const ctx = vm.createContext({ location: { search: '' }, URLSearchParams, setTimeout, console, localStorage });
  ctx.window = ctx;
  for (const f of ['host-detect.js', 'core.js']) vm.runInContext(fs.readFileSync(path.join(JS, f), 'utf8'), ctx, { filename: f });
  return ctx.HUD;
}

test('a setting defined after load picks up its saved local override', () => {
  const HUD = loadCore({ early: 5, late: 7 });
  HUD.settings.defineDefaults({ early: 1 });
  HUD.settings.load();
  assert.equal(HUD.props.early, 5);
  assert.equal(HUD.props.late, undefined, 'unknown until defined');
  HUD.settings.defineDefaults({ late: 2 });
  assert.equal(HUD.props.late, 7);
  assert.deepEqual({ ...HUD.settings.get() }, { early: 5, late: 7 });
});

test('a setting defined after load with nothing saved takes its default', () => {
  const HUD = loadCore({});
  HUD.settings.load();
  HUD.settings.defineDefaults({ later: 3 });
  assert.equal(HUD.props.later, 3);
  assert.deepEqual({ ...HUD.settings.get() }, {});
});
