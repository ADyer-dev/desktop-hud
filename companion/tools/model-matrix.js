// pure half of the model matrix bench: manifest parsing, summary lookup, footprint maths and
// the markdown table. no i/o here so it is unit-testable (model-matrix.test.mjs); the
// orchestration (spawning llama-server, sampling nvidia-smi and the process) is in
// model-matrix-bench.mjs.

const DEFAULT_CTX = 4096;
const DEFAULT_GPU_LAYERS = 99;

/**
 * Parses and validates the model manifest the matrix bench runs.
 *
 * @param {string} text - JSON text: a list of { tag, model, cpuMoe?, gpuLayers?, ctx? } objects
 * @returns {Array<{tag: string, model: string, cpuMoe: number, gpuLayers: number, ctx: number}>} one entry per model with defaults filled
 * @throws {Error} when the JSON is not a list or an entry lacks a tag or model path
 * @example
 * const rows = parseManifest('[{"tag":"qwen","model":"D:/models/q.gguf"}]');
 */
export function parseManifest(text) {
  const list = JSON.parse(text);
  if (!Array.isArray(list)) throw new Error('manifest must be a JSON list of { tag, model } entries');
  return list.map((e, i) => {
    if (!e || typeof e.tag !== 'string' || !e.tag) throw new Error(`manifest entry ${i} has no tag`);
    if (typeof e.model !== 'string' || !e.model) throw new Error(`manifest entry ${i} (${e.tag}) has no model path`);
    return {
      tag: e.tag, model: e.model,
      cpuMoe: Number.isInteger(e.cpuMoe) ? e.cpuMoe : 0,
      gpuLayers: Number.isInteger(e.gpuLayers) ? e.gpuLayers : DEFAULT_GPU_LAYERS,
      ctx: Number.isInteger(e.ctx) ? e.ctx : DEFAULT_CTX,
    };
  });
}

/**
 * Finds the most recent summary line issue-draft-bench.mjs wrote for a tag.
 *
 * @param {string} text - contents of summary.jsonl, one JSON object per line
 * @param {string} tag - the bench --tag value to look for
 * @param {boolean} route - true selects the --route run, false the fixed-repo run
 * @returns {object|null} the parsed summary, or null when no line matches
 * @remarks Unparseable lines are skipped; the last match wins so a re-run replaces an older one.
 */
export function summaryFor(text, tag, route) {
  let found = null;
  for (const line of String(text).split('\n')) {
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    if (obj && obj.tag === tag && Boolean(obj.route) === route) found = obj;
  }
  return found;
}

/**
 * Turns raw process and GPU samples into the background-footprint numbers of the table.
 *
 * @param {object} s - samples taken by the bench
 * @param {number} s.vramBaseMiB - GPU memory used before the server started
 * @param {{vramMiB: number, wsMiB: number, privMiB: number, cpuMs: number, at: number}} s.loaded - right after /health went ok
 * @param {{vramMiB: number, wsMiB: number, privMiB: number, cpuMs: number, at: number}} s.asleep - after the idle unload fired
 * @param {{cpuMs: number, at: number}} s.asleepLater - a second sample while still asleep, for the idle cpu rate
 * @param {{vramMiB: number}} s.afterKill - GPU memory used after the server was killed
 * @returns {{vramLoadedMiB: number, vramAsleepMiB: number, vramLeakMiB: number, ramLoadedMiB: number, ramAsleepMiB: number, privLoadedMiB: number, privAsleepMiB: number, idleCpuPct: number}} deltas against the base
 * @remarks idleCpuPct is process cpu time over wall time between the two asleep samples, in percent of one core.
 */
export function footprintFromSamples(s) {
  const wall = Math.max(1, s.asleepLater.at - s.asleep.at);
  return {
    vramLoadedMiB: s.loaded.vramMiB - s.vramBaseMiB,
    vramAsleepMiB: s.asleep.vramMiB - s.vramBaseMiB,
    vramLeakMiB: s.afterKill.vramMiB - s.vramBaseMiB,
    ramLoadedMiB: s.loaded.wsMiB,
    ramAsleepMiB: s.asleep.wsMiB,
    privLoadedMiB: s.loaded.privMiB,
    privAsleepMiB: s.asleep.privMiB,
    idleCpuPct: +((s.asleepLater.cpuMs - s.asleep.cpuMs) / wall * 100).toFixed(2),
  };
}

const gb = (mib) => (typeof mib === 'number' ? `${(mib / 1000).toFixed(1)} GB` : ''); // MiB/1000, as the research doc rounds
const sec = (ms) => (typeof ms === 'number' ? `${(ms / 1000).toFixed(2)} s` : '');
const frac = (a, n) => (typeof a === 'number' ? `${a}/${n}` : '');

/**
 * Renders the result rows as one markdown table.
 *
 * @param {Array<object>} rows - one object per model as assembled by the bench (see model-matrix-bench.mjs)
 * @returns {string} a GitHub-flavoured markdown table; a row with an error shows the message in place of numbers
 * @example
 * console.log(renderMarkdown(rows));
 */
export function renderMarkdown(rows) {
  const head = '| Model | File | Exact | Kind | Extra | Route repo | Route exact | Draft p50 | p90 | CPU p50 | Cold | VRAM loaded | VRAM asleep | RAM loaded | RAM asleep | Idle CPU |';
  const sep = '|' + '---|'.repeat(16);
  const lines = rows.map((r) => {
    if (r.error) return `| ${r.tag} | ${r.sizeGB ? `${r.sizeGB} GB` : ''} | FAILED: ${r.error} |${' |'.repeat(13)}`;
    return `| ${r.tag} | ${r.sizeGB} GB | ${frac(r.exact, r.n)} | ${frac(r.primary, r.n)} | ${r.avgExtraLabels ?? ''} | ${frac(r.repoOk, r.n)} | ${frac(r.routeExact, r.n)} | ${sec(r.p50)} | ${sec(r.p90)} | ${sec(r.cpuP50)} | ${sec(r.coldMs)} | ${gb(r.vramLoadedMiB)} | ${gb(r.vramAsleepMiB)} | ${gb(r.ramLoadedMiB)} | ${gb(r.ramAsleepMiB)} | ${typeof r.idleCpuPct === 'number' ? `${r.idleCpuPct} %` : ''} |`;
  });
  return [head, sep, ...lines].join('\n') + '\n';
}
