import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './config.js';
import { LlmError } from './llm.js';

// second stage of the issues tab capture box: after llm.js has classified a note into a draft
// (repo, labels, title, short body), this explores the repo's local checkout with a handful of
// read-only tool calls (repos.js) and rewrites the body with what the code shows: where to
// look, the likely cause, a suggested approach. everything cited must come from the tools:
// paths that are not tracked files of that checkout are dropped before the wallpaper sees
// the result, and the prompt forbids inventing behaviour the code does not show.
//
// protocol (llama-server, openai-compatible): tool-calling turns use `tools`; the final answer
// is a separate request with no tools and a json-schema response_format, because llama.cpp
// refuses tools and a grammar in one request. the system prompt and repo map lead every turn
// unchanged so the server's prompt cache covers them (cache_prompt + --cache-reuse).

const PROMPT_FILE = path.join(ROOT, 'prompts', 'issue-enrich.system.md');
const MAX_TURNS_DEFAULT = 8;   // tool-calling turns before the model is told to answer
const TURN_TIMEOUT_MS = 90_000;
const MAX_TOOL_RESULT = 9_000; // chars per tool result kept in the transcript (a 240-line read)
const MAX_NOTE = 2_000;

const TOOLS = [
  { type: 'function', function: { name: 'search', description: 'Case-insensitive regex search over the tracked text files of the repo (git grep -E). Returns path:line: text, at most 40 lines.', parameters: { type: 'object', properties: { pattern: { type: 'string', description: 'extended regex, e.g. "EndTurn|end_turn"' }, glob: { type: 'string', description: 'optional pathspec to narrow, e.g. "src/*.cs" or "wallpaper/js/*"' } }, required: ['pattern'] } } },
  { type: 'function', function: { name: 'read_file', description: 'Read a range of a tracked text file with line numbers. At most 240 lines per call; call again with a later start for more.', parameters: { type: 'object', properties: { path: { type: 'string', description: 'repo-relative path exactly as listed' }, start: { type: 'integer', description: '1-based first line (default 1)' }, end: { type: 'integer', description: 'last line (default start+239)' } }, required: ['path'] } } },
  { type: 'function', function: { name: 'list_dir', description: 'List the tracked files and folders directly under a folder.', parameters: { type: 'object', properties: { path: { type: 'string', description: 'repo-relative folder, "" for the root' } }, required: ['path'] } } },
  { type: 'function', function: { name: 'git_log', description: 'Recent commit subjects, optionally only those touching one file.', parameters: { type: 'object', properties: { path: { type: 'string', description: 'optional repo-relative file' } } } } },
];

// what the model must hand back once it stops exploring. paths are validated after
const ANSWER_SCHEMA = {
  type: 'object',
  properties: {
    where: { type: 'array', maxItems: 6, items: { type: 'object', properties: { path: { type: 'string', maxLength: 200 }, symbol: { type: 'string', maxLength: 80 }, why: { type: 'string', minLength: 10, maxLength: 220 } }, required: ['path', 'symbol', 'why'], additionalProperties: false } },
    cause: { type: 'string', maxLength: 700 },
    approach: { type: 'string', maxLength: 900 },
    confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
  },
  required: ['where', 'cause', 'approach', 'confidence'],
  additionalProperties: false,
};

const cleanText = (text) => String(text ?? '').replace(/\r\n?/g, '\n')
  // eslint-disable-next-line no-control-regex
  .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '').trim();
const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

export class Enricher {
  // llm: the Llm instance (server supervisor + chat) to talk through; repos: LocalRepos
  constructor(cfg, llm, repos, log) {
    this.cfg = cfg || {};
    this.llm = llm;
    this.repos = repos;
    this.log = log;
    this.prompt = fs.existsSync(PROMPT_FILE) ? fs.readFileSync(PROMPT_FILE, 'utf8').trim() : '';
  }

  get configured() { return !!(this.cfg.enabled && this.prompt && this.llm && this.llm.configured); }

  // can this repo be enriched right now? (checkout present and the model not off)
  async available(repo) {
    if (!this.configured) return false;
    if (this.llm.state === 'off' || this.llm.state === 'error') return false;
    return !!(await this.repos.pathOf(repo));
  }

  // explores the checkout and resolves { body, where, cause, approach, confidence, turns,
  // toolCalls, ms }. onProgress({ turn, tool, args }) fires per tool call for the status line.
  // draft = the classifier's { kind, title, body }. throws LlmError with a showable message
  async enrich({ repo, note, draft, onProgress }) {
    const text = cleanText(note).slice(0, MAX_NOTE);
    if (!text) throw new LlmError('type a sentence first');
    const dir = await this.repos.pathOf(repo);
    if (!dir) throw new LlmError(`no local checkout of ${repo} under the configured repoRoots`);
    const t0 = Date.now();
    const map = await this.repos.map(dir);
    const { set: tracked } = await this.repos.tracked(dir);
    const maxTurns = Math.max(1, Number(this.cfg.maxTurns) || MAX_TURNS_DEFAULT);

    // the constant prefix (prompt + map) comes first so every turn hits the prompt cache
    const system = `${this.prompt}\n\n# repository ${repo}\n${map}`;
    const kind = draft?.kind || 'issue';
    const user = `note:\n${text}\n\ndraft so far (${kind}): ${cleanText(draft?.title || '')}\n${cleanText(draft?.body || '')}\n\nexplore the code the note is about, then answer. you have up to ${maxTurns} tool calls.`;
    const messages = [{ role: 'system', content: system }, { role: 'user', content: user }];
    let toolCalls = 0; let turn = 0;
    const seen = new Set(); // tool call signatures, to stop a model that repeats itself
    // the transcript must stay inside the server's window with room for the answer. tokens
    // are estimated at 3 chars each (code with indentation tokenizes densely); past ~70% of
    // the window the next turn is the answer, whatever the turn count says
    const ctx = Number(this.llm.cfg?.contextTokens) || 16384;
    const budgetChars = Math.floor(ctx * 0.7 * 3);
    const size = () => messages.reduce((n, m) => n + (m.content?.length || 0) + (m.tool_calls ? JSON.stringify(m.tool_calls).length : 0), 0);

    for (turn = 1; turn <= maxTurns + 1; turn++) {
      const last = turn > maxTurns || size() > budgetChars;
      const reply = await this.#chat({ messages, tools: last ? undefined : TOOLS, tool_choice: last ? undefined : 'auto' });
      const msg = reply?.choices?.[0]?.message;
      if (!msg) throw new LlmError('the exploring model returned nothing');
      const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
      if (!calls.length || last) {
        // the model stopped calling tools (or was made to): its prose is only context for the
        // structured answer, which is a separate grammar-bound request
        messages.push({ role: 'assistant', content: msg.content || '' });
        break;
      }
      messages.push({ role: 'assistant', content: msg.content || '', tool_calls: calls });
      for (const c of calls) {
        const name = c.function?.name;
        let args = {};
        try { args = JSON.parse(c.function?.arguments || '{}'); } catch { /* the grammar should prevent this */ }
        const key = `${name}:${JSON.stringify(args)}`;
        let result;
        if (seen.has(key)) result = 'error: you already made this exact call; use the earlier result or answer now';
        else result = await this.#tool(dir, name, args);
        seen.add(key);
        toolCalls++;
        onProgress?.({ turn, tool: name, args, calls: toolCalls });
        messages.push({ role: 'tool', tool_call_id: c.id, name, content: clip(String(result), MAX_TOOL_RESULT) });
      }
    }

    // final, tool-free request with the answer grammar
    messages.push({ role: 'user', content: 'now answer with the json object only. cite only files you opened or saw in search results, with their exact paths.' });
    const reply = await this.#chat({ messages, response_format: { type: 'json_schema', json_schema: { name: 'enrichment', schema: ANSWER_SCHEMA } } });
    let json;
    try { json = JSON.parse(reply?.choices?.[0]?.message?.content); } catch { throw new LlmError('the exploring model returned no usable json'); }
    return { ...this.#compose(json, tracked, draft), turns: turn, toolCalls, ms: Date.now() - t0 };
  }

  async #tool(dir, name, args) {
    switch (name) {
      case 'search': return this.repos.search(dir, args);
      case 'read_file': return this.repos.readFile(dir, args);
      case 'list_dir': return this.repos.listDir(dir, args);
      case 'git_log': return this.repos.gitLog(dir, args);
      default: return `error: unknown tool ${name}`;
    }
  }

  async #chat(body) {
    const s = this.cfg.sampling || {};
    const reply = await this.llm.chat({
      ...body,
      temperature: s.temperature ?? 0, top_p: s.topP ?? 1, top_k: s.topK ?? 0, min_p: s.minP ?? 0,
      presence_penalty: s.presencePenalty ?? 0, repeat_penalty: s.repeatPenalty ?? 1,
      max_tokens: body.response_format ? 900 : 700,
      cache_prompt: true,
      chat_template_kwargs: { enable_thinking: false },
    }, TURN_TIMEOUT_MS);
    return reply;
  }

  // model output is untrusted: every cited path must be a tracked file of the checkout, and
  // the body keeps the classifier's opening (the note's own words) above the new sections
  #compose(json, tracked, draft) {
    const where = (Array.isArray(json.where) ? json.where : [])
      .map((w) => ({ path: String(w.path || '').replace(/\\/g, '/').replace(/^\.\//, ''), symbol: cleanText(w.symbol).slice(0, 80), why: cleanText(w.why).slice(0, 220) }))
      .filter((w) => tracked.has(w.path) && w.why);
    const dedup = []; const seenPaths = new Set();
    for (const w of where) { const k = `${w.path}#${w.symbol}`; if (!seenPaths.has(k)) { seenPaths.add(k); dedup.push(w); } }
    const cause = cleanText(json.cause).slice(0, 700);
    const approach = cleanText(json.approach).slice(0, 900);
    const confidence = ['high', 'medium', 'low'].includes(json.confidence) ? json.confidence : 'low';
    const lines = [cleanText(draft?.body || '')].filter(Boolean);
    if (dedup.length) lines.push('', '**where to look**', ...dedup.map((w) => `- \`${w.path}\`${w.symbol ? ` \`${w.symbol}\`` : ''} — ${w.why}`));
    if (cause) lines.push('', `**likely cause** (${confidence} confidence)`, cause);
    if (approach) lines.push('', '**suggested approach**', approach);
    return { body: lines.join('\n').slice(0, 6000), where: dedup, cause, approach, confidence };
  }
}
