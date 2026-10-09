// Runs issue-draft-bench.mjs across a manifest of gguf models and adds the background-footprint
// numbers a model that idles on the desktop all day needs: ram and vram while loaded, ram and
// vram after the idle unload, idle cpu, vram left after kill, and (optionally) the cpu-only
// draft latency. One markdown table and one jsonl out.
//
//   node tools/model-matrix-bench.mjs <manifest.json> [--out dir] [--only tag] [--route] [--cpu]
//                                     [--server <llama-server.exe>] [--sleep 3]
//
//   manifest  [{ "tag": "qwen3.5-4b", "model": "D:/models/.../x.gguf", "cpuMoe": 0, "gpuLayers": 99, "ctx": 4096 }, ...]
//   --route   also run the routing variant (repo picked by the model)
//   --cpu     also run the fixed-repo bench with -ngl 0 (cpu-only latency; slow)
//   --sleep   idle seconds before llama-server unloads during the footprint probe (default 3)
//   --out     default data/bench/matrix (not committed)
import { spawnSync, execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Llm } from '../src/llm.js';
import { DEFAULTS } from '../src/config.js';
import { parseManifest, summaryFor, footprintFromSamples, renderMarkdown } from './model-matrix.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const manifestPath = args[0];
if (!manifestPath || !fs.existsSync(manifestPath)) { console.error('usage: node tools/model-matrix-bench.mjs <manifest.json> [options]'); process.exit(2); }
const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const OUT = path.resolve(ROOT, opt('--out', path.join('data', 'bench', 'matrix')));
const ONLY = opt('--only', '');
const SERVER = opt('--server', process.env.HUD_LLAMA_SERVER || path.join(ROOT, 'runtime', 'llama', 'llama-server.exe'));
const SLEEP = Number(opt('--sleep', '3'));
const PROBE_PORT = 17871;
const WAIT_FOR_FILE_MS = 40 * 60_000;
fs.mkdirSync(OUT, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Reads used GPU memory from nvidia-smi.
 *
 * @returns {number} used MiB, or -1 when nvidia-smi is unavailable
 */
function vram() {
  try { return Number(execSync('nvidia-smi --query-gpu=memory.used --format=csv,noheader,nounits').toString().trim()); } catch { return -1; }
}

/**
 * Samples one process's working set, private bytes and cpu time through PowerShell.
 *
 * @param {number} pid - the llama-server process id
 * @returns {{wsMiB: number, privMiB: number, cpuMs: number}} sizes in MiB and total cpu time in ms; zeros when the process is gone
 */
function procSample(pid) {
  const script = [
    `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue`,
    'if ($p) { @{ ws = $p.WorkingSet64; priv = $p.PrivateMemorySize64; cpu = $p.TotalProcessorTime.TotalMilliseconds } | ConvertTo-Json -Compress } else { Write-Output \'{}\' }',
  ].join('; ');
  try {
    const out = execSync('powershell -NoProfile -Command -', { input: script }).toString().trim();
    const j = JSON.parse(out || '{}');
    return { wsMiB: Math.round((j.ws || 0) / 1048576), privMiB: Math.round((j.priv || 0) / 1048576), cpuMs: Math.round(j.cpu || 0) };
  } catch { return { wsMiB: 0, privMiB: 0, cpuMs: 0 }; }
}

/**
 * Runs issue-draft-bench.mjs as a child for one model and returns its summary line.
 *
 * @param {{tag: string, model: string, cpuMoe: number, gpuLayers: number, ctx: number}} m - manifest entry
 * @param {{route?: boolean, gpuLayers?: number, tagSuffix?: string}} v - variant: routing run, or a gpu-layer override with a tag suffix
 * @returns {object|null} the summary object the bench appended, or null when it failed
 */
function runDraftBench(m, v = {}) {
  const tag = m.tag + (v.tagSuffix || '');
  const argv = ['tools/issue-draft-bench.mjs', m.model, '--tag', tag, '--out', OUT, '--server', SERVER,
    '--gpu-layers', String(v.gpuLayers ?? m.gpuLayers), '--ctx', String(m.ctx), '--cpu-moe', String(m.cpuMoe), ...(v.route ? ['--route'] : [])];
  const log = fs.openSync(path.join(OUT, `bench-${tag}${v.route ? '-route' : ''}.log`), 'w');
  const r = spawnSync(process.execPath, argv, { cwd: ROOT, stdio: ['ignore', log, log], timeout: 30 * 60_000 });
  fs.closeSync(log);
  if (r.status !== 0) return null;
  return summaryFor(fs.readFileSync(path.join(OUT, 'summary.jsonl'), 'utf8'), tag, Boolean(v.route));
}

/**
 * Starts llama-server with a short idle unload, samples the loaded and asleep footprints, kills it.
 *
 * @param {{tag: string, model: string, cpuMoe: number, gpuLayers: number, ctx: number}} m - manifest entry
 * @returns {Promise<object>} the footprint numbers from footprintFromSamples, or { error }
 */
async function probeFootprint(m) {
  const vramBaseMiB = vram();
  const llm = new Llm({
    enabled: true, server: SERVER, model: m.model, port: PROBE_PORT, sleepSeconds: SLEEP, gpuLayers: m.gpuLayers,
    contextTokens: m.ctx, cpuMoeLayers: m.cpuMoe, sampling: DEFAULTS.llm.sampling, yield: { ...DEFAULTS.llm.yield, gpuBusyPct: 0 },
  }, (msg) => fs.appendFileSync(path.join(OUT, `probe-${m.tag}.log`), msg + '\n'));
  llm.start();
  if (llm.state === 'off') return { error: llm.reason };
  try {
    await new Promise((resolve, reject) => llm.on('status', (s) => { if (s.status === 'ready') resolve(); if (s.status === 'error') reject(new Error(s.reason)); }));
  } catch (e) { llm.stop(); return { error: e.message }; }
  const pid = llm.proc?.pid;
  await sleep(1500);
  const loaded = { vramMiB: vram(), ...procSample(pid), at: Date.now() };
  await sleep((SLEEP + 5) * 1000);
  const asleep = { vramMiB: vram(), ...procSample(pid), at: Date.now() };
  await sleep(5000);
  const asleepLater = { ...procSample(pid), at: Date.now() };
  llm.stop();
  await sleep(2000);
  const afterKill = { vramMiB: vram() };
  return footprintFromSamples({ vramBaseMiB, loaded, asleep, asleepLater, afterKill });
}

const manifest = parseManifest(fs.readFileSync(manifestPath, 'utf8')).filter((m) => !ONLY || m.tag === ONLY);
const rows = [];
for (const m of manifest) {
  const row = { tag: m.tag, model: m.model, cpuMoe: m.cpuMoe, gpuLayers: m.gpuLayers, error: '' };
  // a download may still be in flight (the .part next to it): wait for it rather than skip
  for (let waited = 0; !fs.existsSync(m.model) && waited < WAIT_FOR_FILE_MS; waited += 15_000) { if (!waited) console.log(`[${m.tag}] waiting for the file`); await sleep(15_000); }
  if (!fs.existsSync(m.model)) { row.error = 'model file missing'; rows.push(row); console.log(`[${m.tag}] missing`); continue; }
  row.sizeGB = +(fs.statSync(m.model).size / 1e9).toFixed(2);
  console.log(`[${m.tag}] draft bench`);
  const s = runDraftBench(m);
  if (!s) { row.error = `bench failed (see bench-${m.tag}.log)`; rows.push(row); console.log(`[${m.tag}] FAILED`); continue; }
  Object.assign(row, { n: s.n, parsed: s.parsed, exact: s.exact, primary: s.primary, avgExtraLabels: s.avgExtraLabels, p50: s.latencyMs.p50, p90: s.latencyMs.p90, coldMs: s.coldMs, priorities: s.priorities });
  if (args.includes('--route')) {
    console.log(`[${m.tag}] route bench`);
    const r = runDraftBench(m, { route: true });
    if (r) Object.assign(row, { repoOk: r.repoOk, routeExact: r.exact, routeP50: r.latencyMs.p50 });
  }
  if (args.includes('--cpu')) {
    console.log(`[${m.tag}] cpu-only bench`);
    const c = runDraftBench(m, { gpuLayers: 0, tagSuffix: '-cpu' });
    if (c) Object.assign(row, { cpuP50: c.latencyMs.p50, cpuP90: c.latencyMs.p90, cpuExact: c.exact });
  }
  console.log(`[${m.tag}] footprint probe`);
  Object.assign(row, await probeFootprint(m));
  rows.push(row);
  fs.appendFileSync(path.join(OUT, 'matrix.jsonl'), JSON.stringify(row) + '\n');
  console.log(`[${m.tag}] exact ${row.exact}/${row.n} kind ${row.primary}/${row.n} p50 ${row.p50} ms vram ${row.vramLoadedMiB}->${row.vramAsleepMiB} MiB ram ${row.ramLoadedMiB}->${row.ramAsleepMiB} MiB idle cpu ${row.idleCpuPct} %`);
}
fs.writeFileSync(path.join(OUT, 'matrix.md'), renderMarkdown(rows));
console.log(renderMarkdown(rows));
