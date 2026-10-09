import { spawn } from 'node:child_process';

// github issues for the hud's "issues" tab. mirrors discord-feedback-to-issues: the token
// lives only here (never in the wallpaper), the repo must come from a server-side list,
// labels must exist in that repo (checked against github's own list, never trusted from the
// client), and user text is cleaned before it is sent.
// the wallpaper only ever sends { repo, labels, title, body }.

const API = 'https://api.github.com';
const TIMEOUT_MS = 10_000;
const REPO_CACHE_MS = 10 * 60_000;
// strict owner/repo shape; blocks path tricks like "a/b/../../user" in the api url
const REPO_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;
// only issue pages this feature could have produced may be handed to the shell
const ISSUE_URL = /^https:\/\/github\.com\/[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}\/issues\/\d{1,9}$/;
const MAX_BODY = 60_000; // github caps bodies at 65536 chars; leave room for the footer
const MAX_PER_MINUTE = 10; // a stuck key or a rogue client cannot flood a repo
const MAX_LABELS = 20;     // per issue; github itself has no hard cap worth reaching
const MAX_PAGES = 3;       // list endpoints: 300 repos / labels is plenty for one account
const MAX_STATE_CHECKS = 20; // issues looked up per issueStates() call; the widget keeps far fewer

// carries the http status so callers can tell auth problems (expired pat) from
// transient ones. status 0 = network/timeout or a local validation failure.
export class GitHubError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'GitHubError';
    this.status = status;
  }
}

/**
 * Tells whether a value is a github repo in owner/name form.
 *
 * @param {unknown} r - any value
 * @returns {boolean} true for an owner/name string with github's allowed characters and no ".."
 * @example
 * validRepo('octo/desktop-hud'); // true
 */
export const validRepo = (r) => typeof r === 'string' && REPO_PATTERN.test(r) && !r.includes('..');

// strips control chars (keeps tab/newline), normalizes line endings, trims
const cleanText = (text) => String(text ?? '')
  .replace(/\r\n?/g, '\n')
  // eslint-disable-next-line no-control-regex
  .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
  .trim();
const truncate = (text, max) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

/**
 * @typedef {{remaining: number, limit: number, reset: number}} RateLimit - reset is epoch seconds
 * @typedef {{configured: boolean, ok: boolean, login: string|null, kind: 'classic'|'fine-grained'|null,
 *   scopes: string[]|null, rate: RateLimit|null, repos: number|null, allowlist: boolean, problem: string}} GitHubCheck
 */

/**
 * Reads github's rate limit headers.
 *
 * @param {Headers} headers - the response headers
 * @returns {RateLimit|null} null when github sent none
 */
function rateOf(headers) {
  const n = (k) => Number.parseInt(headers.get(k) ?? '', 10);
  const rate = { remaining: n('x-ratelimit-remaining'), limit: n('x-ratelimit-limit'), reset: n('x-ratelimit-reset') };
  return Object.values(rate).every(Number.isFinite) ? rate : null;
}

export class GitHub {
  /**
   * Creates the companion's github client.
   *
   * @param {{token?: string, repos?: string[], labels?: string[]}} cfg - config.json github section
   * @param {(msg: string) => void} log - companion log; never given the token
   */
  constructor(cfg, log) {
    this.log = log;
    this.recent = [];  // timestamps of recent creates, for the rate limit
    this.inflight = false;
    this.reconfigure(cfg);
  }

  /**
   * Takes a (re)read github section: token, repo allowlist and default labels. Caches are dropped
   * when anything changed, so a replaced token never answers from the old token's repo list.
   *
   * @param {{token?: string, repos?: string[], labels?: string[]}} cfg - config.json github section
   * @returns {boolean} true when the token, the allowlist or the labels changed
   * @example
   * if (github.reconfigure(loadConfig().github)) log('github: config reloaded');
   */
  reconfigure(cfg) {
    // config first; the env var keeps the pat out of config.json for anyone who prefers that
    const token = String(cfg.token || process.env.HUD_GITHUB_TOKEN || '').trim();
    const allowlist = (Array.isArray(cfg.repos) ? cfg.repos : []).filter((r) => validRepo(r) || (this.log(`github: ignoring bad repo "${String(r).slice(0, 120)}"`), false));
    const baseLabels = (Array.isArray(cfg.labels) ? cfg.labels : []).filter((l) => typeof l === 'string' && l);
    const same = this.token === token && JSON.stringify(this.allowlist) === JSON.stringify(allowlist) && JSON.stringify(this.baseLabels) === JSON.stringify(baseLabels);
    if (same) return false;
    this.token = token;
    this.allowlist = allowlist;
    this.baseLabels = baseLabels;
    this.cache = null;           // { at, repos }
    this.labelCache = new Map(); // repo -> { at, labels }
    return true;
  }

  get configured() { return this.token.length > 0; }

  /**
   * Checks the stored token against github for the todo widget's settings sheet: who it belongs
   * to, its scopes (classic tokens only; github lists none for fine-grained ones), the rate limit
   * left and how many repos the issues tab may file into.
   *
   * @returns {Promise<GitHubCheck>} the result; `problem` is plain words for the widget, empty when ok
   * @remarks Never throws and never puts the token in the result. One GET /user, plus the repo
   *   list when there is no allowlist (cached 10 minutes like the picker's).
   * @example
   * const c = await github.check(); // { ok: true, login: 'octo', repos: 12, ... }
   */
  async check() {
    const out = { configured: this.configured, ok: false, login: null, kind: null, scopes: null, rate: null, repos: null, allowlist: this.allowlist.length > 0, problem: '' };
    if (!this.configured) return { ...out, problem: 'No GitHub token: paste one under Replace token.' };
    let res;
    try { res = await this.#request('GET', '/user'); } catch (e) {
      return { ...out, problem: `Could not reach GitHub (${e.message.replace(/^github request failed: /, '')}): check the internet connection.` };
    }
    out.rate = rateOf(res.headers);
    if (res.status === 401) return { ...out, problem: 'GitHub rejected the token (wrong, expired or revoked): replace it.' };
    if ((res.status === 403 || res.status === 429) && out.rate && out.rate.remaining === 0) {
      const min = Math.max(1, Math.ceil((out.rate.reset * 1000 - Date.now()) / 60000));
      return { ...out, problem: `GitHub rate limit used up: it comes back in ${min} min.` };
    }
    if (!res.ok) return { ...out, problem: `GitHub answered ${res.status}: try Test connection again in a minute.` };
    const user = await res.json().catch(() => ({}));
    out.login = typeof user.login === 'string' ? user.login.slice(0, 100) : null;
    const scopes = res.headers.get('x-oauth-scopes');
    out.kind = scopes === null ? 'fine-grained' : 'classic';
    out.scopes = scopes === null ? null : scopes.split(',').map((s) => s.trim()).filter(Boolean);
    if (out.scopes && !out.scopes.some((s) => s === 'repo' || s === 'public_repo')) {
      return { ...out, problem: `Signed in as ${out.login}, but the token has no repo scope, so it cannot file issues: make one with the repo scope.` };
    }
    try { out.repos = (await this.repos(false)).length; } catch (e) {
      return { ...out, problem: `Signed in as ${out.login}, but the repo list failed: ${e.message}` };
    }
    return { ...out, ok: true };
  }

  /**
   * Sends one request to the github api with the stored token.
   *
   * @param {string} method - http method
   * @param {string} route - path under https://api.github.com
   * @param {unknown} [body] - json body
   * @returns {Promise<Response>} the response, whatever its status
   * @throws {GitHubError} status 0 on a network failure or timeout
   */
  async #request(method, route, body) {
    try {
      return await fetch(API + route, {
        method,
        headers: {
          authorization: `Bearer ${this.token}`,
          accept: 'application/vnd.github+json',
          'content-type': 'application/json',
          'x-github-api-version': '2022-11-28',
          'user-agent': 'desktop-hud', // github rejects requests without a user agent
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      throw new GitHubError(0, `github request failed: ${err?.message || 'unknown'}`);
    }
  }

  /**
   * Sends one request and reads its json body.
   *
   * @param {string} method - http method
   * @param {string} route - path under https://api.github.com
   * @param {unknown} [body] - json body
   * @returns {Promise<unknown>} the parsed body (github's own json; callers pick the fields they need)
   * @throws {GitHubError} with github's status for a non-2xx answer, 0 for a network failure
   */
  async #api(method, route, body) {
    const res = await this.#request(method, route, body);
    if (!res.ok) {
      // error bodies are small json; cap anyway so logs stay bounded. never log the token.
      const detail = (await res.text().catch(() => '')).slice(0, 300);
      throw new GitHubError(res.status, `github returned ${res.status}: ${detail}`);
    }
    return res.json();
  }

  // a paged list endpoint, up to MAX_PAGES pages; stops early on a short page
  async #list(route) {
    const out = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const batch = await this.#api('GET', `${route}${route.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
      if (!Array.isArray(batch)) break;
      out.push(...batch);
      if (batch.length < 100) break;
    }
    return out;
  }

  // repos the tab may file into: the config allowlist when set, otherwise every non-archived
  // repo with issues enabled that the token can reach (owned, collaborator or org member; a
  // fine-grained token already narrows that to the repos it was granted), recently pushed first.
  async repos(force) {
    if (!this.configured) throw new GitHubError(0, 'no github token configured');
    if (this.allowlist.length) return this.allowlist.map((repo) => ({ repo }));
    if (!force && this.cache && Date.now() - this.cache.at < REPO_CACHE_MS) return this.cache.repos;
    const list = await this.#list('/user/repos?sort=pushed');
    const repos = list
      .filter((r) => !r.archived && r.has_issues && validRepo(r.full_name))
      .map((r) => ({ repo: r.full_name, private: !!r.private }));
    this.cache = { at: Date.now(), repos };
    return repos;
  }

  // the labels a repo defines, for the widget's picker: { name, color (6 hex), description }.
  // cached per repo like the repo list; the repo must be one the picker may file into.
  async labels(repo, force) {
    if (!this.configured) throw new GitHubError(0, 'no github token configured');
    const allowed = await this.repos(false);
    if (!validRepo(repo) || !allowed.some((r) => r.repo === repo)) throw new GitHubError(0, 'repo is not in the allowed list');
    const hit = this.labelCache.get(repo);
    if (!force && hit && Date.now() - hit.at < REPO_CACHE_MS) return hit.labels;
    const list = await this.#list(`/repos/${repo}/labels`);
    const labels = list
      .filter((l) => typeof l.name === 'string' && l.name.length > 0 && l.name.length <= 50)
      .map((l) => ({
        name: l.name,
        color: /^[0-9a-f]{6}$/i.test(l.color) ? l.color.toLowerCase() : '888888',
        description: String(l.description || '').slice(0, 200),
      }));
    this.labelCache.set(repo, { at: Date.now(), labels });
    return labels;
  }

  // creates the issue and resolves { number, url, repo, title }. throws GitHubError with a
  // message that is safe to show in the widget.
  async createIssue({ repo, labels, title, body }) {
    if (!this.configured) throw new GitHubError(0, 'no github token configured');
    // re-validate against the server-side lists; the client's pickers are not a control
    const allowed = await this.repos(false);
    if (!validRepo(repo) || !allowed.some((r) => r.repo === repo)) throw new GitHubError(0, 'repo is not in the allowed list');
    const chosen = [...new Set(Array.isArray(labels) ? labels : [])];
    if (chosen.length > MAX_LABELS || chosen.some((l) => typeof l !== 'string' || !l || l.length > 50)) throw new GitHubError(0, 'bad labels');
    if (chosen.length) {
      // only labels the repo defines: a made-up one would be created on the fly by github
      const known = new Set((await this.labels(repo, false)).map((l) => l.name));
      const unknown = chosen.find((l) => !known.has(l));
      if (unknown) throw new GitHubError(0, `label "${unknown}" does not exist in ${repo}`);
    }

    // titles are single line; github caps them at 256 chars
    const cleanTitle = truncate(cleanText(title).replace(/\s+/g, ' '), 250);
    if (!cleanTitle) throw new GitHubError(0, 'title is required');
    const text = truncate(cleanText(body), MAX_BODY);

    // one at a time: a double enter must not file the same issue twice
    if (this.inflight) throw new GitHubError(0, 'another issue is still being filed');
    const now = Date.now();
    this.recent = this.recent.filter((t) => now - t < 60_000);
    if (this.recent.length >= MAX_PER_MINUTE) throw new GitHubError(0, 'rate limit: too many issues this minute');

    this.inflight = true;
    try {
      const created = await this.#api('POST', `/repos/${repo}/issues`, {
        title: cleanTitle,
        // provenance footer, like the discord integration, so triage can tell where it came from
        body: `${text}${text ? '\n\n' : ''}---\n<sub>filed from desktop hud</sub>`,
        // config-wide labels that do not exist yet are created by github on first use
        labels: [...new Set([...this.baseLabels, ...chosen])],
      });
      this.recent.push(now);
      this.log(`github: filed ${repo}#${created.number}`);
      return { number: created.number, url: created.html_url, repo, title: cleanTitle };
    } finally {
      this.inflight = false;
    }
  }

  // open/closed state of issues the widget filed, so its recently filed list can drop the
  // ones already dealt with. takes [{ repo, number }] and resolves [{ repo, number, state }]
  // with state "open", "closed" or "gone" (404: deleted, transferred, or the token lost the
  // repo; either way not worth a card). entries that fail any other way (network, 401, rate
  // limit) or name a repo outside the allowed list are left out, and the widget keeps them
  // as they were rather than guessing. looked up in parallel; one call per issue is fine for
  // the handful the widget remembers, and a list query per repo would need paging by date
  async issueStates(refs) {
    if (!this.configured) throw new GitHubError(0, 'no github token configured');
    const allowed = new Set((await this.repos(false)).map((r) => r.repo));
    const wanted = (Array.isArray(refs) ? refs : [])
      .filter((x) => x && validRepo(x.repo) && allowed.has(x.repo) && Number.isInteger(x.number) && x.number > 0 && x.number < 1e9)
      .slice(0, MAX_STATE_CHECKS);
    const results = await Promise.all(wanted.map(async ({ repo, number }) => {
      try {
        const issue = await this.#api('GET', `/repos/${repo}/issues/${number}`);
        return { repo, number, state: issue.state === 'closed' ? 'closed' : 'open' };
      } catch (e) {
        if (e.status === 404) return { repo, number, state: 'gone' };
        this.log(`github: state of ${repo}#${number} unknown: ${e.message}`);
        return null;
      }
    }));
    return results.filter(Boolean);
  }

  // opens an issue page in the default browser. the url is pattern-checked and passed as a
  // single argv entry with no shell, so nothing but a github issue link can be launched.
  open(url) {
    if (typeof url !== 'string' || !ISSUE_URL.test(url)) return false;
    spawn('explorer.exe', [url], { detached: true, stdio: 'ignore' }).unref();
    return true;
  }
}
