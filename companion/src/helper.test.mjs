// unit tests for the companion's HudHelper supervisor (no helper process is spawned).
//   node --test companion/src/helper.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Helper } from './helper.js';

/**
 * Builds a Helper whose process is a stub that records every stdin line.
 *
 * @returns {{ helper: Helper, lines: string[] }} the helper and the lines written to its stdin
 */
function stubbed() {
  const lines = [];
  const helper = new Helper(() => {});
  helper.proc = { stdin: { write: (s) => lines.push(s) } };
  return { helper, lines };
}

test('setAudio(true) sends "audio on", setAudio(false) sends "audio off"', () => {
  const { helper, lines } = stubbed();
  helper.setAudio(true);
  helper.setAudio(false);
  assert.deepEqual(lines, ['audio on\n', 'audio off\n']);
});

test('setAudio sends nothing when the state does not change (off is the default)', () => {
  const { helper, lines } = stubbed();
  helper.setAudio(false);
  assert.deepEqual(lines, []);
});
