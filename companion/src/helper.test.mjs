// unit tests for the companion's HudHelper supervisor (no helper process is spawned).
//   node --test companion/src/helper.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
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

test('start pipes the helper stderr into out (logs/hudhelper.log), one line per entry', () => {
  const spawned = [];
  const out = [];
  const helper = new Helper(() => {}, (m) => out.push(m), {
    exe: 'X:/helper/HudHelper.exe',
    exists: () => true,
    spawn: (exe, args, options) => {
      const p = Object.assign(new EventEmitter(), { exe, options });
      p.stdin = { write() {}, on() {} };
      p.stdout = Object.assign(new EventEmitter(), { setEncoding() {} });
      p.stderr = Object.assign(new EventEmitter(), { setEncoding() {} });
      spawned.push(p);
      return p;
    },
  });
  helper.start();
  assert.equal(spawned[0].exe, 'X:/helper/HudHelper.exe');
  assert.deepEqual(spawned[0].options.stdio, ['pipe', 'pipe', 'pipe']);
  spawned[0].stderr.emit('data', 'Unhandled Exception: x\r\n   at Foo()\n');
  assert.deepEqual(out, ['helper stderr: Unhandled Exception: x', 'helper stderr: at Foo()']);
  helper.stopped = true;
});
