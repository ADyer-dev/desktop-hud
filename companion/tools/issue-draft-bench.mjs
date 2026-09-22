// Benchmarks a local gguf model as the issue drafter behind the Issues tab (issue #3).
// Spawns llama-server on loopback, measures cold start and vram, then pushes every fixture in
// prompts/issue-draft.fixtures.json through /v1/chat/completions with a json-schema
// response_format and scores label accuracy, priority calibration and latency.
//
//   node tools/issue-draft-bench.mjs <model.gguf> [--server <llama-server.exe>] [--split] [--route]
//                                    [--tag name] [--out dir] [--ctx 4096] [--ngl 99]
//
//   --server  llama-server.exe to use (default: env HUD_LLAMA_SERVER, then runtime/llama/llama-server.exe)
//   --split   the model emits kind + area labels; this tool maps kind -> the repo's kind label,
//             which is how the companion will do it (the model never picks a kind label directly)
//   --route   the model also picks the repo (grammar: anyOf per repo, labels limited to that repo)
//   --out     where server logs, per-case output and summary.jsonl go (default: data/bench, gitignored)
//
// the prompt lives in prompts/issue-draft.system.md so the companion and this tool share it.
import { spawn, execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const model = args[0];
if (!model || !fs.existsSync(model)) { console.error('usage: node tools/issue-draft-bench.mjs <model.gguf> [options]'); process.exit(2); }
const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const flag = (k) => args.includes(k);
const ROUTE = flag('--route');
const SPLIT = flag('--split');
const TAG = opt('--tag', path.basename(model).replace(/\.gguf$/, ''));
const CTX = opt('--ctx', '4096');
const NGL = opt('--ngl', '99');
const OUT = path.resolve(ROOT, opt('--out', path.join('data', 'bench')));
const LLAMA = opt('--server', process.env.HUD_LLAMA_SERVER || path.join(ROOT, 'runtime', 'llama', 'llama-server.exe'));
const PORT = 17870;
fs.mkdirSync(OUT, { recursive: true });
const fx = JSON.parse(fs.readFileSync(path.join(ROOT, 'prompts', 'issue-draft.fixtures.json'), 'utf8'));
const SYSTEM = fs.readFileSync(path.join(ROOT, 'prompts', 'issue-draft.system.md'), 'utf8').trim();

// used vram in MiB, or -1 without nvidia-smi (the numbers then just read as "unknown")
const vram = () => { try { return Number(execSync('nvidia-smi --query-gpu=memory.used --format=csv,noheader,nounits').toString().trim()); } catch { return -1; } };

// ---------------------------------------------------------------- labels
const KINDS = ['bug', 'feature', 'idea', 'task', 'question', 'research', 'docs', 'testing'];
const PRIOS = ['P0', 'P1', 'P2', 'P3'];
// triage / provenance labels are never offered to the model; the companion filters them the same way
const TRIAGE = new Set(['discord-feedback', 'needs-triage', 'duplicate', 'invalid', 'wontfix', 'help wanted', 'good first issue']);
const KIND_LABELS = new Set(['bug', 'enhancement', 'feature', 'mod-idea', 'documentation', 'question', 'research', 'testing', 'task']);
const PRIO_LABEL = { P0: 'priority:high', P1: 'priority:high', P2: 'priority:medium', P3: 'priority:low' };
const pickable = (repo) => fx.repos[repo].labels.filter(([n]) => !TRIAGE.has(n));
const areaLabels = (repo) => pickable(repo).filter(([n]) => !KIND_LABELS.has(n) && !n.startsWith('priority:'));
const lines = (list) => list.map(([n, d]) => `- ${n}${d ? ` — ${d}` : ''}`).join('\n');
// split mode: kind -> the first matching label the repo defines
function kindLabel(repo, kind) {
  const has = new Set(fx.repos[repo].labels.map(([n]) => n));
  const pref = { bug: ['bug'], feature: ['feature', 'enhancement'], idea: ['mod-idea', 'enhancement'], task: ['task', 'documentation', 'enhancement'], question: ['question'], research: ['research', 'question'], docs: ['documentation'], testing: ['testing', 'task'] }[kind] || [];
  return pref.find((l) => has.has(l));
}

// ---------------------------------------------------------------- schemas
const base = () => ({ title: { type: 'string', minLength: 8, maxLength: 90 }, kind: { type: 'string', enum: KINDS }, body: { type: 'string', maxLength: 1200 } });
const obj = (props) => ({ type: 'object', properties: props, required: Object.keys(props), additionalProperties: false });

function schemaFor(repo) {
  if (SPLIT) {
    const areas = areaLabels(repo).map(([n]) => n);
    return obj({ ...base(), areas: { type: 'array', items: { type: 'string', enum: areas.length ? areas : ['none'] }, maxItems: 2 }, priority: { type: 'string', enum: PRIOS } });
  }
  return obj({ ...base(), labels: { type: 'array', items: { type: 'string', enum: pickable(repo).map(([n]) => n) }, minItems: 1, maxItems: 4 }, priority: { type: 'string', enum: PRIOS } });
}

// route mode: the model picks the repo first; the grammar then only allows that repo's labels
const routeSchema = () => ({ type: 'object', anyOf: Object.keys(fx.repos).map((repo) => obj({ repo: { type: 'string', const: repo }, ...schemaFor(repo).properties })) });

function userMsg(c) {
  if (SPLIT) {
    return `repo: ${c.repo}\nabout: ${fx.repos[c.repo].hint}\n\narea labels available in this repo (add one only if the note names that area):\n${lines(areaLabels(c.repo)) || '(none)'}\n\nnote:\n${c.in}`;
  }
  if (!ROUTE) {
    return `repo: ${c.repo}\nabout: ${fx.repos[c.repo].hint}\n\nlabels available in this repo:\n${lines(pickable(c.repo))}\n\nrecently filed titles (for context, do not repeat them):\n${(fx.recentTitles[c.repo] || []).map((t) => `- ${t}`).join('\n')}\n\nnote:\n${c.in}`;
  }
  const repos = Object.entries(fx.repos).map(([r, v]) => `### ${r}\n${v.hint}\nlabels:\n${lines(pickable(r))}`).join('\n\n');
  return `pick the repo the note belongs to, then draft the issue.\n\n${repos}\n\nnote:\n${c.in}`;
}

// ---------------------------------------------------------------- server lifecycle
async function waitHealthy(proc, timeoutMs = 120_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (proc.exitCode !== null) throw new Error(`server exited ${proc.exitCode}`);
    try { const r = await fetch(`http://127.0.0.1:${PORT}/health`); if (r.ok) return Date.now() - t0; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('server did not become healthy');
}

async function main() {
  const vramBefore = vram();
  const log = fs.createWriteStream(path.join(OUT, `server-${TAG}.log`));
  // the flags the companion will use too: everything on the gpu, no thinking, no web ui
  const proc = spawn(LLAMA, ['--model', model, '--host', '127.0.0.1', '--port', String(PORT), '-ngl', NGL, '-c', CTX, '-np', '1',
    '--jinja', '--reasoning', 'off', '--no-reasoning-preserve', '--no-webui', '--flash-attn', 'on'], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  proc.stdout.pipe(log); proc.stderr.pipe(log);
  let coldMs;
  try { coldMs = await waitHealthy(proc); } catch (e) { console.error(e.message); proc.kill(); process.exit(1); }
  const vramLoaded = vram();
  console.log(`[${TAG}] cold start ${coldMs} ms (spawn → /health ok), vram ${vramBefore} → ${vramLoaded} MiB (+${vramLoaded - vramBefore})`);

  const results = [];
  const out = fs.createWriteStream(path.join(OUT, `out-${TAG}${ROUTE ? '-route' : ''}${SPLIT ? '-split' : ''}.jsonl`));
  const cases = [fx.cases[0], ...fx.cases]; // first case twice: the first call pays for warmup
  for (let i = 0; i < cases.length; i++) {
    const c = cases[i];
    const schema = ROUTE ? routeSchema() : schemaFor(c.repo);
    const body = {
      messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: userMsg(c) }],
      temperature: 0, max_tokens: 500,
      response_format: { type: 'json_schema', json_schema: { name: 'issue', schema } },
      chat_template_kwargs: { enable_thinking: false },
    };
    const t1 = Date.now();
    let res, json, err = '';
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(60_000) });
      res = await r.json();
      const text = res.choices?.[0]?.message?.content ?? '';
      try { json = JSON.parse(text); } catch { err = 'unparseable json'; }
    } catch (e) { err = e.message; }
    const ms = Date.now() - t1;
    const tm = res?.timings || {};
    const rec = { i: i === 0 ? 'warmup' : i, in: c.in, repoWant: c.repo, want: c.want, ms, prompt_n: tm.prompt_n, predicted_n: tm.predicted_n, tps: tm.predicted_per_second && Math.round(tm.predicted_per_second), out: json, err, finish: res?.choices?.[0]?.finish_reason };
    if (json && SPLIT) {
      // the companion's job in split mode: kind -> label, areas as given, priority label only when it says something
      const has = new Set(fx.repos[c.repo].labels.map(([n]) => n));
      const prio = json.priority !== 'P2' && has.has(PRIO_LABEL[json.priority]) ? PRIO_LABEL[json.priority] : null;
      json.labels = [kindLabel(c.repo, json.kind), ...(json.areas || []).filter((a) => a !== 'none'), prio].filter(Boolean);
    }
    if (json) {
      const labels = [...new Set(json.labels || [])];
      const allowed = new Set(fx.repos[ROUTE ? (json.repo in fx.repos ? json.repo : c.repo) : c.repo].labels.map(([n]) => n));
      rec.labelsOk = labels.every((l) => allowed.has(l));
      rec.hit = c.want.filter((l) => labels.includes(l)).length;
      rec.extra = labels.filter((l) => !c.want.includes(l));
      rec.exact = rec.hit === c.want.length && rec.extra.length === 0;
      rec.primaryOk = labels.includes(c.want[0]);
      if (ROUTE) rec.repoOk = json.repo === c.repo;
    }
    out.write(JSON.stringify(rec) + '\n');
    if (i > 0) results.push(rec);
    console.log(`${String(rec.i).padStart(6)} ${String(ms).padStart(5)}ms ${rec.err ? 'ERR ' + rec.err : `${rec.exact ? 'exact' : rec.primaryOk ? 'prim ' : 'MISS '} labels=${JSON.stringify(json.labels)} ${ROUTE ? (rec.repoOk ? 'repo✓' : 'repo✗ ' + json.repo) : ''} ${json.priority} | ${json.title}`}`);
  }
  out.end();
  proc.kill();
  await new Promise((r) => setTimeout(r, 1500));
  const ok = results.filter((r) => r.out);
  const lat = results.map((r) => r.ms).sort((a, b) => a - b);
  const summary = {
    tag: TAG, route: ROUTE, split: SPLIT, coldMs, vramDeltaMiB: vramLoaded - vramBefore, vramAfterKillMiB: vram(),
    n: results.length, parsed: ok.length,
    exact: ok.filter((r) => r.exact).length, primary: ok.filter((r) => r.primaryOk).length, labelsOutsideList: ok.filter((r) => !r.labelsOk).length,
    repoOk: ROUTE ? ok.filter((r) => r.repoOk).length : undefined,
    avgExtraLabels: +(ok.reduce((s, r) => s + r.extra.length, 0) / Math.max(1, ok.length)).toFixed(2),
    latencyMs: { p50: lat[Math.floor(lat.length / 2)], p90: lat[Math.floor(lat.length * 0.9)], max: lat[lat.length - 1], first: results[0]?.ms },
    tps: Math.round(ok.reduce((s, r) => s + (r.tps || 0), 0) / Math.max(1, ok.length)),
    avgOutTokens: Math.round(ok.reduce((s, r) => s + (r.predicted_n || 0), 0) / Math.max(1, ok.length)),
    priorities: ok.reduce((m, r) => (m[r.out.priority] = (m[r.out.priority] || 0) + 1, m), {}),
  };
  fs.appendFileSync(path.join(OUT, 'summary.jsonl'), JSON.stringify(summary) + '\n');
  console.log(JSON.stringify(summary, null, 1));
}
main();
