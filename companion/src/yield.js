import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ROOT } from './config.js';

// keeps the drafting model out of the way of whatever the user is doing. two halves: the
// llama-server argv (built here so llm.js and the bench share one definition) and the
// contention rule that decides whether a draft may touch the gpu right now. the pure parts
// (serverArgs, gpuBusy, shouldCheckContention) are unit-tested in yield.test.mjs; the rest
// shells out to nvidia-smi and helper/LowPri.exe.
//
// what "out of the way" means here, in layers (docs/research in polyframe has the measurements):
//   cpu    IDLE_PRIORITY_CLASS on the child (os.setPriority) plus llama-server's own --prio -1
//          and a thread cap, so a draft on the cpu path never starves a foreground app
//   cores  EcoQoS (LowPri.exe): windows schedules the process onto e-cores whenever the
//          p-cores have foreground work, and lowers its clocks
//   ram    MEMORY_PRIORITY_LOW (LowPri.exe): the model's pages are the first evicted under
//          pressure; mmap (the default) keeps them soft, never committed
//   gpu    WDDM scheduling class IDLE (LowPri.exe): its work packets are scheduled last;
//          --sleep-idle-seconds drops the weights out of vram after N idle seconds
//   policy before a draft, after our own gpu has been quiet for a moment: refuse to wake or
//          run the model while another program has the gpu busy or a full-screen d3d app owns
//          the display, instead of contending with it

const LOWPRI_EXE = path.join(ROOT, 'helper', 'LowPri.exe');
const OWN_GPU_QUIET_MS = 2000;   // nvidia-smi's utilization is a 1 s window: skip the check right after our own request
const POLL_MS = 1000;
const QUNS_BUSY = 2;             // SHQueryUserNotificationState: presentation-ish states that mean "do not disturb"
const QUNS_RUNNING_D3D_FULL_SCREEN = 3;
const QUNS_PRESENTATION_MODE = 4;

/**
 * Builds the llama-server argv for a config: model, loopback port, gpu split, reasoning off,
 * idle unload, and the yield flags (process priority, thread cap) when configured.
 *
 * @param {object} cfg - llm config: port, gpuLayers, contextTokens, cpuMoeLayers, sleepSeconds, yield?
 * @param {string} model - absolute path of the gguf
 * @returns {string[]} arguments for spawn(llama-server, args)
 * @remarks --prio -1 is llama-server's own low priority (its threads), separate from the
 * process class node sets; --threads-batch matches -t so prompt processing is capped too.
 * @example
 * spawn(server, serverArgs(cfg, '/models/x.gguf'));
 */
export function serverArgs(cfg, model) {
  const y = cfg.yield || {};
  return [
    '--model', model, '--host', '127.0.0.1', '--port', String(cfg.port),
    '-ngl', String(cfg.gpuLayers), '-c', String(cfg.contextTokens), '-np', '1',
    // the gguf's own chat template with thinking off: qwen3.5 thinks by default and its card says
    // only the template's enable_thinking switch turns that off (the /nothink soft switch is not
    // supported), which is what --reasoning off sets; the per-request chat_template_kwargs
    // repeats it so a server default cannot flip it back. no reasoning-preserve (granite errors
    // under a grammar with it), no web ui, and the idle unload that keeps vram free for games
    '--jinja', '--reasoning', 'off', '--no-reasoning-preserve', '--no-webui', '--flash-attn', 'on',
    // prompt cache across the turns of an exploration (enrich.js): a turn only re-reads the
    // tokens after the longest cached prefix, so the system prompt + repo map are paid once
    '--cache-reuse', '256',
    // mixture-of-experts models bigger than vram: the expert weights of the first N layers
    // live in system ram (the 3B active parameters keep it fast); dense models ignore it
    ...(Number(cfg.cpuMoeLayers) > 0 ? ['--n-cpu-moe', String(cfg.cpuMoeLayers)] : []),
    ...(cfg.sleepSeconds > 0 ? ['--sleep-idle-seconds', String(cfg.sleepSeconds)] : []),
    ...(y.lowPriority ? ['--prio', '-1'] : []),
    ...(Number(y.threads) > 0 ? ['-t', String(y.threads), '--threads-batch', String(y.threads)] : []),
  ];
}

/**
 * Decides whether a gpu utilization reading counts as another program needing the gpu.
 *
 * @param {number} utilPct - utilization from nvidia-smi, or -1 when unknown
 * @param {number} thresholdPct - yield.gpuBusyPct; 0 disables the check
 * @returns {boolean} true when the model should not run right now
 */
export function gpuBusy(utilPct, thresholdPct) {
  if (!(thresholdPct > 0) || !(utilPct >= 0)) return false;
  return utilPct >= thresholdPct;
}

/**
 * Decides whether the contention check applies to this request.
 *
 * @param {object|undefined} y - the yield config block
 * @param {number} lastUsed - timestamp of our own last request to the model
 * @param {number} now - current timestamp
 * @returns {boolean} false when the check is disabled or our own gpu work is what nvidia-smi would report
 */
export function shouldCheckContention(y, lastUsed, now) {
  if (!y || !(y.gpuBusyPct > 0)) return false;
  return now - lastUsed >= OWN_GPU_QUIET_MS;
}

/**
 * Reads overall gpu utilization from nvidia-smi.
 *
 * @returns {Promise<number>} percent, or -1 when nvidia-smi is missing or fails
 */
export function gpuUtilization() {
  return new Promise((resolve) => {
    execFile('nvidia-smi', ['--query-gpu=utilization.gpu', '--format=csv,noheader,nounits'], { timeout: 3000, windowsHide: true }, (err, out) => {
      const n = Number(String(out || '').trim());
      resolve(err || !Number.isFinite(n) ? -1 : n);
    });
  });
}

/**
 * Asks the shell whether a full-screen or presentation app owns the display.
 *
 * @returns {Promise<boolean>} true when a d3d full-screen app, presentation mode or a busy state is active; false when the helper is missing
 */
export function displayOwnedByApp() {
  if (!fs.existsSync(LOWPRI_EXE)) return Promise.resolve(false);
  return new Promise((resolve) => {
    execFile(LOWPRI_EXE, ['quns'], { timeout: 3000, windowsHide: true }, (err, out) => {
      const s = Number(String(out || '').trim());
      resolve(!err && [QUNS_BUSY, QUNS_RUNNING_D3D_FULL_SCREEN, QUNS_PRESENTATION_MODE].includes(s));
    });
  });
}

/**
 * Waits until the gpu is free of other programs, up to yield.gpuWaitSeconds.
 *
 * @param {object|undefined} y - the yield config block (gpuBusyPct, gpuWaitSeconds)
 * @param {number} lastUsed - timestamp of our own last request, so our own work is not mistaken for contention
 * @param {(msg: string) => void} log - companion logger
 * @returns {Promise<boolean>} true when the model may run, false when it should refuse
 */
export async function waitForGpu(y, lastUsed, log) {
  if (!shouldCheckContention(y, lastUsed, Date.now())) return true;
  const deadline = Date.now() + Math.max(0, Number(y.gpuWaitSeconds) || 0) * 1000;
  for (;;) {
    const [util, owned] = await Promise.all([gpuUtilization(), displayOwnedByApp()]);
    if (!owned && !gpuBusy(util, y.gpuBusyPct)) return true;
    if (Date.now() >= deadline) { log(`llm: gpu contended (util ${util} %, display owned ${owned}); draft refused`); return false; }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

/**
 * Marks a freshly spawned llama-server as background work: idle cpu class from node, then
 * EcoQoS, low memory priority and idle gpu scheduling through LowPri.exe when it exists.
 *
 * @param {number} pid - the child's process id
 * @param {(msg: string) => void} log - companion logger
 * @param {boolean} [helper=true] - also run LowPri.exe; false at spawn time, when the process has no gpu context yet
 * @returns {void}
 * @remarks Best effort: a missing helper or a refused call is logged, never fatal. Called twice
 * per server: at spawn (cpu class only, so the model load already yields) and again once
 * /health is ok, because llama-server's own --prio raises the class back to below-normal
 * during startup and the WDDM call needs the cuda context to exist.
 */
export function lowerPriority(pid, log, helper = true) {
  // node's PRIORITY_LOW (19) is IDLE_PRIORITY_CLASS on windows
  try { os.setPriority(pid, os.constants.priority.PRIORITY_LOW); } catch (e) { log(`llm: could not set idle priority: ${e.message}`); }
  if (!helper) return;
  if (!fs.existsSync(LOWPRI_EXE)) { log('llm: helper/LowPri.exe missing (run install.ps1); ecoqos, memory and gpu priority not set'); return; }
  const p = spawn(LOWPRI_EXE, [String(pid)], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let out = '';
  p.stdout.on('data', (d) => { out += d; });
  p.stderr.on('data', (d) => { out += d; });
  p.on('error', (e) => log(`llm: LowPri: ${e.message}`));
  p.on('exit', (code) => log(`llm: background priority (${out.trim().split(/\r?\n/).join(', ')})${code ? ` exit ${code}` : ''}`));
}
