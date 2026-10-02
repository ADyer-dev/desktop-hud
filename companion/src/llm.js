import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './config.js';
import { serverArgs, lowerPriority, waitForGpu } from './yield.js';
import { tailLines } from './logs.js';

// local drafting model behind the issues tab's capture box: one short note in, an issue draft
// out. supervises a llama-server child on loopback (portable llama.cpp build, see install.ps1)
// and talks to its openai-compatible endpoint with a json-schema grammar, so the reply is
// always well-formed json. the model only classifies and writes text; every field is mapped
// and re-checked here against the repo's real label list before the wallpaper sees it, and
// filing still goes through github.js untouched. research and numbers: docs/research/.
//
// status, as broadcast to the wallpaper:
//   off       disabled, or llama-server / the model file is missing (the tab is the plain form)
//   starting  child spawned, model loading (about 2 s cold)
//   ready     answering; a draft takes about 0.5 s on the gpu
//   asleep    idle past sleepSeconds: llama-server dropped the model from vram, the next draft
//             reloads it first (about 1.6 s). inferred from our own idle clock, the server
//             does not report it
//   error     kept crashing; reason says why

const PROMPT_FILE = path.join(ROOT, 'prompts', 'issue-draft.system.md');
const HEALTH_POLL_MS = 250;
const START_TIMEOUT_MS = 120_000;  // model load from a cold disk cache
const DRAFT_TIMEOUT_MS = 40_000;   // wake (1.6 s) + cpu-only draft (5 s) + a wide margin
const RESTART_DELAY_MS = 5_000;
const MAX_CRASHES = 3;             // within CRASH_WINDOW_MS: give up and report instead of looping
const CRASH_WINDOW_MS = 10 * 60_000;
const MAX_NOTE = 2_000;            // chars; a note is a sentence or two, anything longer is a paste
const MAX_ROUTE_REPOS = 12;        // routing grammar size stays sane
const KINDS = ['bug', 'feature', 'idea', 'task', 'docs', 'testing', 'question', 'research'];
const PRIORITIES = ['P0', 'P1', 'P2', 'P3'];
// which repo label each kind maps to, first one the repo defines wins. the model never picks a
// kind label itself: that was the single biggest accuracy win in the research
const KIND_LABELS = {
  bug: ['bug'], feature: ['feature', 'enhancement'], idea: ['mod-idea', 'enhancement'],
  task: ['task', 'documentation', 'enhancement'], docs: ['documentation'], testing: ['testing', 'task'],
  question: ['question'], research: ['research', 'question'],
};
const ALL_KIND_LABELS = new Set(Object.values(KIND_LABELS).flat());
// triage / provenance labels are state, not content: never offered to the model
const TRIAGE_LABELS = new Set(['discord-feedback', 'needs-triage', 'duplicate', 'invalid', 'wontfix', 'help wanted', 'good first issue']);
const PRIORITY_LABEL = { P0: 'priority:high', P1: 'priority:high', P2: 'priority:medium', P3: 'priority:low' };

// message is safe to show in the widget
export class LlmError extends Error {
  constructor(message) { super(message); this.name = 'LlmError'; }
}

const cleanText = (text) => String(text ?? '')
  .replace(/\r\n?/g, '\n')
  // eslint-disable-next-line no-control-regex
  .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
  .trim();
const isLabel = (l) => l && typeof l.name === 'string' && l.name.length > 0 && l.name.length <= 50;
// labels the model may add as "areas": the repo's own list minus kind, priority and triage ones
const areaLabels = (labels) => labels.filter(isLabel).filter((l) => !ALL_KIND_LABELS.has(l.name) && !l.name.startsWith('priority:') && !TRIAGE_LABELS.has(l.name));
// the same priority rule the prompt states, applied to the note itself; null = nothing said
function priorityFromWords(note) {
  const t = String(note).toLowerCase();
  if (/\b(urgent|crash(es|ed|ing)?|data loss|loses? (all )?(my )?(data|work|notes))\b/.test(t)) return 'P0';
  if (/\b(asap|important|people keep asking|blocker|blocking)\b/.test(t)) return 'P1';
  if (/\b(low prio(rity)?|nice to have|someday|not urgent|whenever)\b/.test(t)) return 'P3';
  return null;
}
// a note that names one of the candidate repos is filed there without asking the model. the
// routing grammar branches on the repo, so a wrong pick drags the whole draft with it, and the
// 4b model sent a "spire qol mod" note to the hud (issue #31). names are compared word by word,
// so "spire qol", "spire-qol" and "sts2-spire-qol" all match: the full owner/name, the bare
// name, and the name with its generic leading words (sts2, mod) dropped while two words remain.
// exactly one repo matching pins it; none or several leave the choice to the model
const GENERIC_NAME_WORDS = new Set(['sts2', 'mod', 'mods']);
const words = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
function repoNameForms(repo) {
  const name = repo.split('/').pop();
  const forms = new Set([words(repo), words(name)]);
  let rest = words(name).split(' ');
  while (rest.length > 2 && GENERIC_NAME_WORDS.has(rest[0])) { rest = rest.slice(1); forms.add(rest.join(' ')); }
  return [...forms].filter(Boolean);
}
export function namedRepo(note, repos) {
  const text = ` ${words(note)} `;
  const hits = repos.filter((r) => repoNameForms(r).some((f) => text.includes(` ${f} `)));
  return hits.length === 1 ? hits[0] : null;
}
// the repo a draft goes into when the widget sent one (issue #39). a repo the user picked for
// this note stands. one only carried over from the last filed issue is a default, not a
// choice: a note that names another of `repos` goes there instead, otherwise the default holds
export function draftRepo(note, repo, picked, repos) {
  if (picked) return repo;
  const named = namedRepo(note, repos);
  return named || repo;
}
const labelLines = (labels) => labels.map((l) => `- ${l.name}${l.description ? ` — ${String(l.description).slice(0, 200)}` : ''}`).join('\n') || '(none)';

export class Llm extends EventEmitter {
  /**
   * Creates an idle drafting model supervisor; start() spawns llama-server.
   *
   * @param {object} cfg - the llm block of config.json (server, model, port, yield, ...)
   * @param {(msg: string) => void} log - companion logger
   * @param {((line: string) => void) | null} [out] - receives llama-server's own log lines (logs/llama-server.log)
   * @returns {Llm} the supervisor
   * @example
   * const llm = new Llm(cfg.llm, log, createLogger('llama-server'));
   */
  constructor(cfg, log, out = null) {
    super();
    this.cfg = cfg;
    this.log = log;
    this.out = out;
    this.server = path.resolve(ROOT, String(cfg.server || ''));
    this.model = path.resolve(ROOT, String(cfg.model || ''));
    this.prompt = fs.existsSync(PROMPT_FILE) ? fs.readFileSync(PROMPT_FILE, 'utf8').trim() : '';
    this.proc = null;
    this.stopped = false;
    this.crashes = [];   // timestamps of recent exits
    this.lastUsed = 0;   // last request that kept the model awake
    this.busy = 0;       // drafts in flight (the server has one slot; they queue there)
    this.state = 'off';
    this.reason = '';
  }

  // configured = worth starting; the reason explains an "off" in the widget
  get configured() {
    if (!this.cfg.enabled) { this.reason = 'disabled in config.json (llm.enabled)'; return false; }
    if (!this.prompt) { this.reason = 'prompts/issue-draft.system.md is missing'; return false; }
    if (!fs.existsSync(this.server)) { this.reason = 'llama-server is not installed (run install.ps1)'; return false; }
    if (!fs.existsSync(this.model)) { this.reason = `model file missing: ${path.basename(this.model)} (run install.ps1)`; return false; }
    return true;
  }

  // "asleep" is inferred: llama-server unloads after sleepSeconds idle and /health stays 200
  get status() {
    if (this.state === 'ready' && this.cfg.sleepSeconds > 0 && !this.busy && Date.now() - this.lastUsed > this.cfg.sleepSeconds * 1000) return 'asleep';
    return this.state;
  }

  #set(state, reason = '') {
    if (state === this.state && reason === this.reason) return;
    this.state = state;
    this.reason = reason;
    this.emit('status', { status: this.status, reason });
  }

  get #base() { return `http://127.0.0.1:${this.cfg.port}`; }

  start() {
    if (this.proc || this.stopped) return;
    if (!this.configured) { this.log(`llm: off (${this.reason})`); this.#set('off', this.reason); return; }
    // the flags (chat template with thinking off, idle unload, moe offload, low priority and
    // thread cap) are built in yield.js so the bench and the companion share one definition
    const args = serverArgs(this.cfg, this.model);
    let proc;
    try {
      proc = spawn(this.server, args, { cwd: path.dirname(this.server), stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    } catch (e) { this.#set('error', `could not start llama-server: ${e.message}`); return; }
    this.proc = proc;
    // background work from the first instruction: idle cpu class, ecoqos, low memory priority,
    // idle gpu scheduling (yield.js). the user's foreground apps always win
    if (this.cfg.yield?.lowPriority) lowerPriority(proc.pid, this.log, false);
    this.#set('starting');
    this.log(`llm: starting llama-server (${path.basename(this.model)}, port ${this.cfg.port})`);
    // stderr is the server log: every line goes to logs/llama-server.log, the last few also into
    // the crash message
    const tailOf = tailLines(proc.stderr, this.out);
    proc.on('error', (e) => this.log(`llm: ${e.message}`));
    proc.on('exit', (code) => {
      this.proc = null;
      if (this.stopped) return;
      const now = Date.now();
      this.crashes = [...this.crashes.filter((t) => now - t < CRASH_WINDOW_MS), now];
      const tail = tailOf();
      const why = tail.filter((l) => /error|E srv/i.test(l)).pop() || tail[tail.length - 1] || '';
      this.log(`llm: llama-server exited (${code}) ${why}`);
      if (this.crashes.length >= MAX_CRASHES) { this.#set('error', `llama-server keeps exiting (code ${code}); see data/logs/llama-server.log`); return; }
      this.#set('starting');
      setTimeout(() => this.start(), RESTART_DELAY_MS);
    });
    this.#waitHealthy(proc);
  }

  async #waitHealthy(proc) {
    const t0 = Date.now();
    while (this.proc === proc && Date.now() - t0 < START_TIMEOUT_MS) {
      try {
        const r = await fetch(`${this.#base}/health`, { signal: AbortSignal.timeout(2000) });
        if (r.ok) {
          this.lastUsed = Date.now(); // load counts as use: the idle clock starts now
          // the full background treatment now that the cuda context exists and llama-server's
          // own startup priority change is behind us (yield.js)
          if (this.cfg.yield?.lowPriority) lowerPriority(proc.pid, this.log);
          this.#set('ready');
          this.log(`llm: ready in ${Date.now() - t0} ms`);
          return;
        }
      } catch { /* not listening yet */ }
      await new Promise((r) => setTimeout(r, HEALTH_POLL_MS));
    }
    if (this.proc === proc) { this.log('llm: llama-server never became healthy'); proc.kill(); }
  }

  stop() {
    this.stopped = true;
    this.proc?.kill();
    this.proc = null;
  }

  // ---------------------------------------------------------------- drafting
  // one of: { note, repo, labels, hint } (labels = that repo's list from github.js, hint = the
  // one-line repo description from config, if any) or { note, candidates: [{ repo, hint,
  // labels }] } (no repo picked: the model routes it). resolves { repo, kind, title, body,
  // labels, priority }; throws LlmError with a message the widget can show.
  async draft({ note, repo, labels, hint, candidates }) {
    const text = cleanText(note).slice(0, MAX_NOTE);
    if (!text) throw new LlmError('type a sentence first');
    if (this.state === 'off') throw new LlmError(`drafting is off: ${this.reason}`);
    if (this.state === 'error') throw new LlmError(`drafting model failed: ${this.reason}`);
    if (this.state === 'starting') throw new LlmError('the drafting model is still starting, try again in a moment');

    // routing, unless the note itself names one candidate: then that is the repo and the model
    // only classifies and writes, exactly as if the widget had picked it
    if (!repo && Array.isArray(candidates)) {
      const pinned = namedRepo(text, candidates.filter((c) => c && typeof c.repo === 'string').map((c) => c.repo));
      const c = pinned && candidates.find((x) => x.repo === pinned);
      if (c && Array.isArray(c.labels)) { repo = pinned; labels = c.labels; hint = c.hint; this.log(`llm: the note names ${pinned}, filed there without routing`); }
    }
    let schema, user, repos;
    if (repo) {
      if (!Array.isArray(labels)) throw new LlmError('no label list for the repo');
      repos = new Map([[repo, labels]]);
      schema = this.#schema(labels);
      const about = cleanText(hint).slice(0, 300);
      user = `repo: ${repo}${about ? `\nabout: ${about}` : ''}\n\narea labels available in this repo (add one only if the note names that area):\n${labelLines(areaLabels(labels))}\n\nnote:\n${text}`;
    } else {
      const list = (Array.isArray(candidates) ? candidates : []).filter((c) => c && typeof c.repo === 'string' && Array.isArray(c.labels)).slice(0, MAX_ROUTE_REPOS);
      if (!list.length) throw new LlmError('pick a repository first');
      repos = new Map(list.map((c) => [c.repo, c.labels]));
      // the grammar branches on the repo (first property), so only that repo's areas are allowed.
      // the area rule is repeated per repo exactly as in the single-repo prompt: without it the
      // model tacked the first area in the list onto half the routed drafts (bench, route mode)
      schema = { type: 'object', anyOf: list.map((c) => { const s = this.#schema(c.labels); return { ...s, properties: { repo: { type: 'string', const: c.repo }, ...s.properties }, required: ['repo', ...s.required] }; }) };
      user = `pick the repo the note belongs to, then draft the issue.\n\n${list.map((c) => `### ${c.repo}\n${cleanText(c.hint).slice(0, 300) || '(no description)'}\narea labels (add one only if the note names that area):\n${labelLines(areaLabels(c.labels))}`).join('\n\n')}\n\nnote:\n${text}`;
    }

    // decoding comes from config (defaults: the model card's instruct-mode recipe, see config.js);
    // every field is sent explicitly so llama-server's own defaults (top_k 40, min_p 0.05) never
    // apply by accident. max_tokens is well over the grammar's 1200-char body cap
    const s = this.cfg.sampling || {};
    const body = {
      messages: [{ role: 'system', content: this.prompt }, { role: 'user', content: user }],
      temperature: s.temperature ?? 0, top_p: s.topP ?? 1, top_k: s.topK ?? 0, min_p: s.minP ?? 0,
      presence_penalty: s.presencePenalty ?? 0, repeat_penalty: s.repeatPenalty ?? 1,
      ...(Number.isInteger(s.seed) ? { seed: s.seed } : {}),
      max_tokens: 500,
      response_format: { type: 'json_schema', json_schema: { name: 'issue', schema } },
      chat_template_kwargs: { enable_thinking: false },
    };
    const reply = await this.chat(body, DRAFT_TIMEOUT_MS);
    const content = reply?.choices?.[0]?.message?.content;
    let json;
    try { json = JSON.parse(content); } catch { throw new LlmError('the drafting model returned no usable json, try again'); }
    if (reply?.choices?.[0]?.finish_reason === 'length') throw new LlmError('the draft ran on too long, try a shorter note');
    return this.#toDraft(json, repo || json.repo, repos, text);
  }

  // one openai-compatible chat completion against this server, for draft() and for the
  // tool-calling turns of enrich.js. resolves the parsed reply; throws LlmError with a message
  // the widget can show. counts as use for the idle clock either way
  async chat(body, timeoutMs = DRAFT_TIMEOUT_MS) {
    if (this.state === 'off') throw new LlmError(`drafting is off: ${this.reason}`);
    if (this.state === 'error') throw new LlmError(`drafting model failed: ${this.reason}`);
    if (this.state === 'starting') throw new LlmError('the drafting model is still starting, try again in a moment');
    // another program has the gpu (a game, a render, a full-screen app): wait a little, then
    // refuse rather than wake the model into its vram and time slices (yield.js)
    if (!this.busy && !(await waitForGpu(this.cfg.yield, this.lastUsed, this.log))) throw new LlmError('the gpu is busy with another program, try again when it is done');
    this.busy++;
    let res;
    try {
      res = await fetch(`${this.#base}/v1/chat/completions`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      throw new LlmError(e.name === 'TimeoutError' ? 'the drafting model took too long (is a game hogging the gpu?)' : `drafting model unreachable: ${e.message}`);
    } finally {
      this.busy--;
      this.lastUsed = Date.now();
    }
    if (!res.ok) {
      const detail = (await res.text().catch(() => '')).slice(0, 200);
      throw new LlmError(`drafting model returned ${res.status}: ${detail}`);
    }
    return res.json().catch(() => null);
  }

  // the split schema: the model classifies (kind, areas, priority) and writes title + body.
  // area names are an enum from the repo's list; the grammar cannot emit anything else
  #schema(labels) {
    const areas = areaLabels(labels).map((l) => l.name);
    const props = {
      title: { type: 'string', minLength: 8, maxLength: 90 },
      kind: { type: 'string', enum: KINDS },
      body: { type: 'string', maxLength: 1200 },
      areas: { type: 'array', items: { type: 'string', enum: areas.length ? areas : ['none'] }, maxItems: 2 },
      priority: { type: 'string', enum: PRIORITIES },
    };
    return { type: 'object', properties: props, required: Object.keys(props), additionalProperties: false };
  }

  // model output is untrusted even though the grammar shaped it: every field is re-derived
  // from server-side tables and the repo's label list. labels the repo does not define are
  // dropped (github.js would refuse them anyway)
  #toDraft(json, repo, repos, note) {
    if (!repos.has(repo)) throw new LlmError('the drafting model picked a repo outside the list');
    const known = new Set(repos.get(repo).filter(isLabel).map((l) => l.name));
    const kind = KINDS.includes(json.kind) ? json.kind : 'feature';
    // the note's own words win over the model's guess: the priority rule is explicit and a
    // 4b model applies it inconsistently on borderline notes
    const priority = priorityFromWords(note) || (PRIORITIES.includes(json.priority) ? json.priority : 'P2');
    const kindLabel = KIND_LABELS[kind].find((l) => known.has(l));
    const allowedAreas = new Set(areaLabels(repos.get(repo)).map((l) => l.name));
    const areas = (Array.isArray(json.areas) ? json.areas : []).filter((a) => typeof a === 'string' && allowedAreas.has(a)).slice(0, 2);
    // priority:medium is the default: only worth a label when the note said something
    const prioLabel = priority !== 'P2' && known.has(PRIORITY_LABEL[priority]) ? PRIORITY_LABEL[priority] : null;
    const title = cleanText(json.title).replace(/\s+/g, ' ').slice(0, 250);
    if (!title) throw new LlmError('the drafting model returned an empty title, try again');
    return {
      repo, kind, priority, title,
      body: cleanText(json.body).slice(0, 4000),
      labels: [...new Set([kindLabel, ...areas, prioLabel].filter(Boolean))],
    };
  }
}
