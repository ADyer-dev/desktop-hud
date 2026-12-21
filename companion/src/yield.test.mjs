// unit tests for the pure half of yield.js (the llama-server argv and the contention rule).
//   node --test companion/src/yield.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { serverArgs, gpuBusy, shouldCheckContention } from './yield.js';

const base = { port: 17866, gpuLayers: 99, contextTokens: 4096, cpuMoeLayers: 0, sleepSeconds: 300 };

test('serverArgs carries the model, loopback port and the shipped flags', () => {
  const a = serverArgs(base, 'D:/m.gguf');
  assert.equal(a[a.indexOf('--model') + 1], 'D:/m.gguf');
  assert.equal(a[a.indexOf('--host') + 1], '127.0.0.1');
  assert.equal(a[a.indexOf('--port') + 1], '17866');
  assert.equal(a[a.indexOf('-ngl') + 1], '99');
  assert.equal(a[a.indexOf('-c') + 1], '4096');
  for (const f of ['--jinja', '--no-reasoning-preserve', '--no-webui', '--cache-reuse']) assert.ok(a.includes(f), f);
  assert.equal(a[a.indexOf('--sleep-idle-seconds') + 1], '300');
  assert.ok(!a.includes('--n-cpu-moe'));
});

test('serverArgs omits the idle unload at 0 and adds cpu-moe when set', () => {
  const a = serverArgs({ ...base, sleepSeconds: 0, cpuMoeLayers: 36 }, 'x.gguf');
  assert.ok(!a.includes('--sleep-idle-seconds'));
  assert.equal(a[a.indexOf('--n-cpu-moe') + 1], '36');
});

test('serverArgs lowers the process priority and caps threads by default', () => {
  const a = serverArgs({ ...base, yield: { lowPriority: true, threads: 8 } }, 'x.gguf');
  assert.equal(a[a.indexOf('--prio') + 1], '-1');
  assert.equal(a[a.indexOf('-t') + 1], '8');
  assert.equal(a[a.indexOf('--threads-batch') + 1], '8');
});

test('serverArgs leaves priority and threads alone when yield is off', () => {
  const a = serverArgs({ ...base, yield: { lowPriority: false, threads: 0 } }, 'x.gguf');
  assert.ok(!a.includes('--prio'));
  assert.ok(!a.includes('-t'));
  assert.ok(!a.includes('--threads-batch'));
  const b = serverArgs(base, 'x.gguf'); // no yield block at all: same as off
  assert.ok(!b.includes('--prio'));
});

test('gpuBusy compares utilization against the threshold and ignores unknowns', () => {
  assert.equal(gpuBusy(85, 70), true);
  assert.equal(gpuBusy(70, 70), true);
  assert.equal(gpuBusy(40, 70), false);
  assert.equal(gpuBusy(-1, 70), false);  // nvidia-smi missing: never block
  assert.equal(gpuBusy(99, 0), false);   // threshold 0 = check disabled
});

test('shouldCheckContention skips the check right after our own request', () => {
  const now = 100_000;
  assert.equal(shouldCheckContention({ gpuBusyPct: 70 }, now - 500, now), false);   // we just used the gpu
  assert.equal(shouldCheckContention({ gpuBusyPct: 70 }, now - 5000, now), true);   // idle long enough
  assert.equal(shouldCheckContention({ gpuBusyPct: 0 }, now - 5000, now), false);   // disabled
  assert.equal(shouldCheckContention(undefined, now - 5000, now), false);           // no yield block
});

test('lowerPriority puts a child process into the idle priority class', { skip: process.platform !== 'win32' }, async () => {
  const { spawn, execSync } = await import('node:child_process');
  const { lowerPriority } = await import('./yield.js');
  // the child outlives the check by far: a cold powershell on a busy ci runner can take over 10 s
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', windowsHide: true });
  const logged = [];
  try {
    lowerPriority(child.pid, (m) => logged.push(m));
    await new Promise((r) => setTimeout(r, 1200));
    const cls = execSync(`powershell -NoProfile -Command "(Get-Process -Id ${child.pid}).PriorityClass"`).toString().trim();
    assert.equal(cls, 'Idle', logged.join(' | '));
    assert.ok(!logged.some((m) => m.includes('could not set idle priority')), logged.join(' | '));
  } finally { child.kill(); }
});
