// Scores a local gguf model as the issue drafter behind the Issues tab (issue #3), through the
// same code path the companion uses (src/llm.js: same server flags, prompt, schema and label
// mapping), so a prompt or model change is measured exactly as it will ship.
// Runs every note in prompts/issue-draft.fixtures.json and reports label accuracy, priority
// calibration, latency, cold start and vram.
//
//   node tools/issue-draft-bench.mjs <model.gguf> [--server <llama-server.exe>] [--route]
//                                    [--tag name] [--out dir] [--gpu-layers 99] [--ctx 4096]
//                                    [--sampling '{"temperature":0}'] [--seed 42]
//
//   --server  llama-server.exe to use (default: env HUD_LLAMA_SERVER, then runtime/llama/llama-server.exe)
//   --route   no repo given: the model picks it from the fixture repos' hints (routing accuracy)
//   --out     per-case output and summary.jsonl (default: data/bench, not committed)
//   --sampling json merged over the config default (src/config.js llm.sampling); greedy is
//             '{"temperature":0}'. --seed fixes the rng so a run repeats (default 42, -1 = random)
//
// gate for shipping a change (docs/research/issue-drafting-local-model.md): at least 26/32 exact,
// 29/32 kind, warm p50 under 1 s (the research ran on 30 fixtures; two routing notes were added
// for issue #31, so the same 80 % / 90 % bar is 26 and 29 now).
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Llm } from '../src/llm.js';
import { DEFAULTS } from '../src/config.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const model = args[0];
if (!model || !fs.existsSync(model)) { console.error('usage: node tools/issue-draft-bench.mjs <model.gguf> [options]'); process.exit(2); }
const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const ROUTE = args.includes('--route');
const TAG = opt('--tag', path.basename(model).replace(/\.gguf$/, ''));
const OUT = path.resolve(ROOT, opt('--out', path.join('data', 'bench')));
fs.mkdirSync(OUT, { recursive: true });
const fx = JSON.parse(fs.readFileSync(path.join(ROOT, 'prompts', 'issue-draft.fixtures.json'), 'utf8'));
// fixtures store labels as [name, description] pairs; llm.js takes github.js's shape
const labelsOf = (repo) => fx.repos[repo].labels.map(([name, description]) => ({ name, description }));
const candidates = Object.entries(fx.repos).map(([repo, v]) => ({ repo, hint: v.hint, labels: labelsOf(repo) }));

// used vram in MiB, or -1 without nvidia-smi
const vram = () => { try { return Number(execSync('nvidia-smi --query-gpu=memory.used --format=csv,noheader,nounits').toString().trim()); } catch { return -1; } };

// decoding: the shipped default, overridden per run, with a fixed seed so a run repeats
const seed = Number(opt('--seed', '42'));
const sampling = { ...DEFAULTS.llm.sampling, ...JSON.parse(opt('--sampling', '{}')), ...(seed >= 0 ? { seed } : {}) };
const llm = new Llm({
  enabled: true, server: opt('--server', process.env.HUD_LLAMA_SERVER || path.join(ROOT, 'runtime', 'llama', 'llama-server.exe')),
  model: path.resolve(model), port: 17870, sleepSeconds: 0, gpuLayers: Number(opt('--gpu-layers', '99')), contextTokens: Number(opt('--ctx', String(DEFAULTS.llm.contextTokens))),
  cpuMoeLayers: Number(opt('--cpu-moe', '0')), // moe models bigger than vram, see config.js
  sampling, yield: { ...DEFAULTS.llm.yield, gpuBusyPct: 0 }, // the shipped priority flags; never refuse our own bench
}, (msg) => fs.appendFileSync(path.join(OUT, `server-${TAG}.log`), msg + '\n'));
console.log(`[${TAG}] sampling ${JSON.stringify(sampling)}`);

const vramBefore = vram();
const t0 = Date.now();
llm.start();
if (llm.state === 'off') { console.error(`cannot start: ${llm.reason}`); process.exit(1); }
const coldMs = await new Promise((resolve, reject) => llm.on('status', (s) => { if (s.status === 'ready') resolve(Date.now() - t0); if (s.status === 'error') reject(new Error(s.reason)); }));
const vramLoaded = vram();
console.log(`[${TAG}] cold start ${coldMs} ms, vram ${vramBefore} → ${vramLoaded} MiB (+${vramLoaded - vramBefore})`);

const out = fs.createWriteStream(path.join(OUT, `out-${TAG}${ROUTE ? '-route' : ''}.jsonl`));
const results = [];
const cases = [fx.cases[0], ...fx.cases]; // first case twice: the first call pays for warmup
for (let i = 0; i < cases.length; i++) {
  const c = cases[i];
  const t1 = Date.now();
  let d, err = '';
  try {
    d = ROUTE ? await llm.draft({ note: c.in, candidates }) : await llm.draft({ note: c.in, repo: c.repo, labels: labelsOf(c.repo), hint: fx.repos[c.repo].hint });
  } catch (e) { err = e.message; }
  const ms = Date.now() - t1;
  const rec = { i: i === 0 ? 'warmup' : i, in: c.in, repoWant: c.repo, want: c.want, ms, out: d, err };
  if (d) {
    rec.hit = c.want.filter((l) => d.labels.includes(l)).length;
    rec.extra = d.labels.filter((l) => !c.want.includes(l));
    rec.exact = rec.hit === c.want.length && rec.extra.length === 0;
    rec.primaryOk = d.labels.includes(c.want[0]);
    if (ROUTE) rec.repoOk = d.repo === c.repo;
  }
  out.write(JSON.stringify(rec) + '\n');
  if (i > 0) results.push(rec);
  console.log(`${String(rec.i).padStart(6)} ${String(ms).padStart(5)}ms ${err ? 'ERR ' + err : `${rec.exact ? 'exact' : rec.primaryOk ? 'prim ' : 'MISS '} ${JSON.stringify(d.labels)} ${ROUTE ? (rec.repoOk ? 'repo✓' : 'repo✗ ' + d.repo) : ''} ${d.priority} | ${d.title}`}`);
}
out.end();
llm.stop();
await new Promise((r) => setTimeout(r, 1500));
const ok = results.filter((r) => r.out);
const lat = results.map((r) => r.ms).sort((a, b) => a - b);
const summary = {
  tag: TAG, route: ROUTE, sampling, coldMs, vramDeltaMiB: vramLoaded - vramBefore, vramAfterKillMiB: vram(),
  n: results.length, parsed: ok.length,
  exact: ok.filter((r) => r.exact).length, primary: ok.filter((r) => r.primaryOk).length,
  repoOk: ROUTE ? ok.filter((r) => r.repoOk).length : undefined,
  avgExtraLabels: +(ok.reduce((s, r) => s + r.extra.length, 0) / Math.max(1, ok.length)).toFixed(2),
  latencyMs: { p50: lat[Math.floor(lat.length / 2)], p90: lat[Math.floor(lat.length * 0.9)], max: lat[lat.length - 1], first: results[0]?.ms },
  priorities: ok.reduce((m, r) => (m[r.out.priority] = (m[r.out.priority] || 0) + 1, m), {}),
};
fs.appendFileSync(path.join(OUT, 'summary.jsonl'), JSON.stringify(summary) + '\n');
console.log(JSON.stringify(summary, null, 1));
