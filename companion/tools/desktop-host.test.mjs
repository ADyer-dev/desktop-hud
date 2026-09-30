// unit tests for the desktop-mode page code (wallpaper/js/host-detect.js, wallpaper/js/desktop-host.js).
// The page files are plain scripts, so they run in a vm context with stubs. This file lives
// outside wallpaper/ so the Wallpaper Engine sync never copies it.
//   node --test companion/tools/desktop-host.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const WALLPAPER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'wallpaper');
const JS = path.join(WALLPAPER, 'js');

/**
 * Runs page scripts in a fresh vm context.
 *
 * @param {string[]} files - file names under wallpaper/js, run in order
 * @param {object} globals - the context's globals
 * @returns {object} the context after the scripts ran (top-level functions are its properties)
 */
function load(files, globals) {
  const ctx = vm.createContext({ URLSearchParams, ...globals });
  for (const f of files) vm.runInContext(fs.readFileSync(path.join(JS, f), 'utf8'), ctx, { filename: f });
  return ctx;
}

test('hudHostKind: ?host=desktop is the desktop host', () => {
  const { hudHostKind } = load(['host-detect.js'], {});
  assert.equal(hudHostKind('?host=desktop', false), 'desktop');
  assert.equal(hudHostKind('?token=x&host=desktop', true), 'desktop');
});

test('hudHostKind: the Wallpaper Engine API means we', () => {
  const { hudHostKind } = load(['host-detect.js'], {});
  assert.equal(hudHostKind('', true), 'we');
  assert.equal(hudHostKind('?host=other', true), 'we');
});

test('hudHostKind: neither means a plain browser', () => {
  const { hudHostKind } = load(['host-detect.js'], {});
  assert.equal(hudHostKind('', false), 'browser');
  assert.equal(hudHostKind(undefined, false), 'browser');
});

test('index.html loads host-detect.js after config.js and right before core.js', () => {
  const html = fs.readFileSync(path.join(WALLPAPER, 'index.html'), 'utf8');
  const detect = html.indexOf('<script src="js/host-detect.js"></script>');
  assert.ok(detect > html.indexOf('<script src="config.js"></script>'), 'after config.js');
  assert.ok(detect >= 0 && detect < html.indexOf('<script src="js/core.js"></script>'), 'before core.js');
});
