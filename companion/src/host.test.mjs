// unit tests for the companion's HudHost supervisor (no process is spawned: spawn is a stub).
//   node --test companion/src/host.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Host, configLine, describeStatus } from './host.js';

/**
 * Builds a stand-in for a spawned child process.
 *
 * @returns {EventEmitter & {stdin: object, stdout: EventEmitter, stderr: EventEmitter, kill: () => void}} the fake process
 */
function fakeProc() {
  const p = new EventEmitter();
  p.stdin = { lines: [], ended: false, write(s) { this.lines.push(s); }, end() { this.ended = true; }, on() {} };
  p.stdout = Object.assign(new EventEmitter(), { setEncoding() {} });
  p.stderr = Object.assign(new EventEmitter(), { setEncoding() {} });
  p.exitCode = null;
  p.signalCode = null;
  p.killed = false;
  p.kill = () => { p.killed = true; };
  return p;
}

/**
 * Builds a Host wired to fakes: a spawn that records calls, a manual clock and a manual timer list.
 *
 * @param {{exists?: boolean, out?: (msg: string) => void}} [opts] - exists: false simulates a missing HudHost.exe; out receives the host's own output
 * @returns {{host: Host, logs: string[], spawned: object[], timers: object[], setNow: (v: number) => void, setExists: (v: boolean) => void}} the harness
 */
function harness(opts = {}) {
  const logs = [];
  const spawned = [];
  const timers = [];
  let now = 0;
  let present = opts.exists !== false;
  const host = new Host((m) => logs.push(m), {
    out: opts.out,
    exe: 'X:/helper/HudHost.exe',
    exists: () => present,
    spawn: (exe, args, options) => { const p = fakeProc(); Object.assign(p, { exe, args, options }); spawned.push(p); return p; },
    now: () => now,
    schedule: (fn, ms) => { const t = { fn, ms, cancelled: false }; timers.push(t); return t; },
    cancel: (t) => { if (t) t.cancelled = true; },
  });
  return { host, logs, spawned, timers, setNow: (v) => { now = v; }, setExists: (v) => { present = v; } };
}

const CFG = { port: 17865, token: 'abc', monitor: 'MSI MP165 E6', pid: 4242 };

test('configLine is one compact JSON line with port, token, monitor and pid', () => {
  assert.equal(configLine(CFG), '{"port":17865,"token":"abc","monitor":"MSI MP165 E6","pid":4242}\n');
});

test('describeStatus labels fatal lines and passes other lines through', () => {
  assert.deepEqual(describeStatus('{"t":"fatal","message":"boom"}'), { text: 'host fatal: boom', fatal: 'boom' });
  assert.deepEqual(describeStatus('{"t":"nav","ok":true}'), { text: 'host: {"t":"nav","ok":true}', fatal: null });
  assert.deepEqual(describeStatus('not json'), { text: 'host: not json', fatal: null });
});

test('start spawns HudHost with piped stdio, windowsHide off, and sends the config line', () => {
  const { host, spawned } = harness();
  host.start(CFG);
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].exe, 'X:/helper/HudHost.exe');
  assert.deepEqual(spawned[0].options.stdio, ['pipe', 'pipe', 'pipe']);
  assert.equal(spawned[0].options.windowsHide, false);
  assert.deepEqual(spawned[0].stdin.lines, [configLine(CFG)]);
});

test('a missing exe is logged and nothing is spawned', () => {
  const { host, spawned, logs } = harness({ exists: false });
  host.start(CFG);
  assert.equal(spawned.length, 0);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /host missing .*install\.ps1 -DesktopHost/);
});

test('an exe removed before a respawn is logged once and never respawned', () => {
  const { host, spawned, logs, timers, setExists } = harness();
  host.start(CFG);
  setExists(false);
  spawned[0].emit('exit', 1, null);
  timers[0].fn();
  assert.equal(spawned.length, 1);
  assert.equal(timers.length, 1);
  assert.match(logs.at(-1), /host missing .*install\.ps1 -DesktopHost/);
});

test('stdout status lines are logged, also when a line arrives in two chunks', () => {
  const { host, spawned, logs } = harness();
  host.start(CFG);
  spawned[0].stdout.emit('data', '{"t":"nav","ok":tr');
  spawned[0].stdout.emit('data', 'ue}\r\n{"t":"fatal","message":"boom"}\n');
  assert.deepEqual(logs, ['host: {"t":"nav","ok":true}', 'host fatal: boom']);
});

test('stderr lines are logged as host stderr', () => {
  const { host, spawned, logs } = harness();
  host.start(CFG);
  spawned[0].stderr.emit('data', 'System.Exception: x\r\n   at Foo()\n');
  assert.deepEqual(logs, ['host stderr: System.Exception: x', 'host stderr: at Foo()']);
});

test('with deps.out, the host output goes there; fatal lines and the exit also reach the companion log', () => {
  const out = [];
  const { host, spawned, logs } = harness({ out: (m) => out.push(m) });
  host.start(CFG);
  spawned[0].stdout.emit('data', '{"t":"nav","ok":true}\n{"t":"fatal","message":"boom"}\n');
  spawned[0].stderr.emit('data', 'trace\n');
  spawned[0].emit('exit', 1, null);
  assert.deepEqual(out, ['host: {"t":"nav","ok":true}', 'host fatal: boom', 'host stderr: trace']);
  assert.equal(logs[0], 'host fatal: boom');
  assert.match(logs[1], /host exited \(code 1; last: boom\)/);
  assert.equal(logs.length, 2);
});

test('an exit schedules a respawn with the back-off and logs the reason and the last fatal message', () => {
  const { host, spawned, logs, timers, setNow } = harness();
  host.start(CFG);
  spawned[0].stdout.emit('data', '{"t":"fatal","message":"boom"}\n');
  setNow(500);
  spawned[0].emit('exit', 1, null);
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, 2000);
  assert.match(logs.at(-1), /host exited \(code 1; last: boom\); restarting in 2 s/);
  timers[0].fn();
  assert.equal(spawned.length, 2);
  assert.deepEqual(spawned[1].stdin.lines, [configLine(CFG)]);
  spawned[1].emit('exit', 1, null);
  assert.equal(timers[1].ms, 4000);
});

test('ten minutes of uptime resets the back-off to 2 s', () => {
  const { host, spawned, timers, setNow } = harness();
  host.start(CFG);
  spawned[0].emit('exit', 1, null);
  timers[0].fn();
  spawned[1].emit('exit', 1, null);
  assert.equal(timers[1].ms, 4000);
  timers[1].fn();
  setNow(600_000);
  spawned[2].emit('exit', 1, null);
  assert.equal(timers[2].ms, 2000);
});

test('a spawn error counts as one exit, not two', () => {
  const { host, spawned, logs, timers } = harness();
  host.start(CFG);
  spawned[0].emit('error', new Error('spawn ENOENT'));
  spawned[0].emit('exit', -4058, null);
  assert.equal(timers.length, 1);
  assert.match(logs.at(-1), /spawn error: spawn ENOENT/);
});

test('stop ends stdin, kills after 1 s only while the host still runs, and never respawns', () => {
  const { host, spawned, timers } = harness();
  host.start(CFG);
  host.stop();
  assert.equal(spawned[0].stdin.ended, true);
  const kill = timers.find((t) => t.ms === 1000);
  assert.ok(kill, 'a 1 s kill timer');
  kill.fn();
  assert.equal(spawned[0].killed, true);
  spawned[0].emit('exit', null, 'SIGTERM');
  assert.equal(timers.filter((t) => t.ms !== 1000).length, 0);
});

test('stop does not kill a host that already exited', () => {
  const { host, spawned, timers } = harness();
  host.start(CFG);
  host.stop();
  spawned[0].exitCode = 0;
  spawned[0].emit('exit', 0, null);
  timers.find((t) => t.ms === 1000).fn();
  assert.equal(spawned[0].killed, false);
});

test('stop cancels a pending respawn', () => {
  const { host, spawned, timers } = harness();
  host.start(CFG);
  spawned[0].emit('exit', 1, null);
  host.stop();
  assert.equal(timers[0].cancelled, true);
});
