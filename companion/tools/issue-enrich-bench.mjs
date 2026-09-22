// Scores a local gguf model as the code explorer behind the Issues tab (src/enrich.js), through
// the same code path the companion uses: same server flags, prompt, tools, repo map and answer
// schema. Runs every note in prompts/issue-enrich.fixtures.json against the real local checkouts
// and reports grounding (did it cite one of the expected files; how many cited paths were not
// tracked files and got dropped), tool calls, turns, latency, cold start and vram. The full
// enriched bodies land in data/bench/enrich-<tag>.md for reading: the numbers say whether the
// model found the right place, only the text says whether what it wrote is worth filing.
//
//   node tools/issue-enrich-bench.mjs <model.gguf> [--server <llama-server.exe>] [--tag name]
//       [--gpu-layers 99] [--cpu-moe 0] [--ctx 16384] [--max-turns 8] [--only <substring>]
//       [--sampling '{"temperature":0}'] [--seed 42] [--out dir]
//
//   --cpu-moe N  expert weights of the first N layers in system ram (moe models bigger than vram)
//   --only       run only cases whose repo or note contains the substring
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Llm } from '../src/llm.js';
import { Enricher } from '../src/enrich.js';
import { LocalRepos } from '../src/repos.js';
import { DEFAULTS, loadConfig } from '../src/config.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const model = args[0];
if (!model || !fs.existsSync(model)) { console.error('usage: node tools/issue-enrich-bench.mjs <model.gguf> [options]'); process.exit(2); }
const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const TAG = opt('--tag', path.basename(model).replace(/\.gguf$/, ''));
const OUT = path.resolve(ROOT, opt('--out', path.join('data', 'bench')));
fs.mkdirSync(OUT, { recursive: true });
const fx = JSON.parse(fs.readFileSync(path.join(ROOT, 'prompts', 'issue-enrich.fixtures.json'), 'utf8'));
const only = opt('--only', '');
const cases = fx.cases.filter((c) => !only || c.repo.includes(only) || c.in.includes(only));
const cfg = loadConfig();
const repos = new LocalRepos(cfg.github.repoRoots?.length ? cfg.github.repoRoots : DEFAULTS.github.repoRoots, () => {});
await repos.refresh(true);

const vram = () => { try { return Number(execSync('nvidia-smi --query-gpu=memory.used --format=csv,noheader,nounits').toString().trim()); } catch { return -1; } };
const seed = Number(opt('--seed', '42'));
const sampling = { ...DEFAULTS.llm.enrich.sampling, ...JSON.parse(opt('--sampling', '{}')), ...(seed >= 0 ? { seed } : {}) };
const log = (msg) => fs.appendFileSync(path.join(OUT, `server-enrich-${TAG}.log`), msg + '\n');
const llm = new Llm({
  enabled: true, server: opt('--server', process.env.HUD_LLAMA_SERVER || path.join(ROOT, 'runtime', 'llama', 'llama-server.exe')),
  model: path.resolve(model), port: 17871, sleepSeconds: 0, gpuLayers: Number(opt('--gpu-layers', '99')),
  cpuMoeLayers: Number(opt('--cpu-moe', '0')), contextTokens: Number(opt('--ctx', String(DEFAULTS.llm.enrich.contextTokens))),
}, log);
const enricher = new Enricher({ enabled: true, maxTurns: Number(opt('--max-turns', String(DEFAULTS.llm.enrich.maxTurns))), sampling }, llm, repos, log);
if (!enricher.configured) { console.error('enricher not configured (prompt missing?)'); process.exit(1); }
console.log(`[${TAG}] sampling ${JSON.stringify(sampling)} ctx ${llm.cfg.contextTokens} cpu-moe ${llm.cfg.cpuMoeLayers} max-turns ${enricher.cfg.maxTurns}`);

const vramBefore = vram();
const t0 = Date.now();
llm.start();
if (llm.state === 'off') { console.error(`cannot start: ${llm.reason}`); process.exit(1); }
const coldMs = await new Promise((resolve, reject) => llm.on('status', (s) => { if (s.status === 'ready') resolve(Date.now() - t0); if (s.status === 'error') reject(new Error(s.reason)); }));
const vramLoaded = vram();
console.log(`[${TAG}] cold start ${coldMs} ms, vram ${vramBefore} → ${vramLoaded} MiB (+${vramLoaded - vramBefore})`);

const md = fs.createWriteStream(path.join(OUT, `enrich-${TAG}.md`));
md.write(`# enrich bench ${TAG}\n\n`);
const results = [];
for (let i = 0; i < cases.length; i++) {
  const c = cases[i];
  const draft = { kind: c.kind, title: c.in, body: `**what happens**\n${c.in}` };
  const trail = [];
  const t1 = Date.now();
  let r, err = '';
  try {
    r = await enricher.enrich({ repo: c.repo, note: c.in, draft, onProgress: (p) => trail.push(`${p.tool}(${JSON.stringify(p.args)})`) });
  } catch (e) { err = e.message; }
  const ms = Date.now() - t1;
  const cited = r ? r.where.map((w) => w.path) : [];
  const rec = { i: i + 1, repo: c.repo, in: c.in, ms, err, toolCalls: r?.toolCalls ?? trail.length, turns: r?.turns, cited, hit: cited.some((p) => c.expect.includes(p)), confidence: r?.confidence, trail };
  results.push(rec);
  console.log(`${String(i + 1).padStart(3)} ${String(ms).padStart(6)}ms ${err ? 'ERR ' + err : `${rec.hit ? 'hit ' : 'MISS'} calls=${rec.toolCalls} ${rec.confidence} cited=${JSON.stringify(cited)}`} | ${c.in.slice(0, 60)}`);
  md.write(`## ${i + 1}. ${c.repo}: ${c.in}\n\nexpected any of: ${c.expect.join(', ')}\n\ntool calls (${trail.length}):\n${trail.map((t) => `- ${t}`).join('\n')}\n\n${err ? `error: ${err}` : r.body}\n\n---\n\n`);
}
md.end();
llm.stop();
await new Promise((res) => setTimeout(res, 1500));
const ok = results.filter((r) => !r.err);
const lat = results.map((r) => r.ms).sort((a, b) => a - b);
const summary = {
  tag: TAG, bench: 'enrich', sampling, cpuMoe: llm.cfg.cpuMoeLayers, ctx: llm.cfg.contextTokens, coldMs, vramDeltaMiB: vramLoaded - vramBefore,
  n: results.length, ok: ok.length, hit: ok.filter((r) => r.hit).length,
  avgCalls: +(ok.reduce((s, r) => s + r.toolCalls, 0) / Math.max(1, ok.length)).toFixed(1),
  avgCited: +(ok.reduce((s, r) => s + r.cited.length, 0) / Math.max(1, ok.length)).toFixed(1),
  confidence: ok.reduce((m, r) => (m[r.confidence] = (m[r.confidence] || 0) + 1, m), {}),
  latencyMs: { p50: lat[Math.floor(lat.length / 2)], p90: lat[Math.floor(lat.length * 0.9)], max: lat[lat.length - 1] },
};
fs.appendFileSync(path.join(OUT, 'summary.jsonl'), JSON.stringify(summary) + '\n');
console.log(JSON.stringify(summary, null, 1));
