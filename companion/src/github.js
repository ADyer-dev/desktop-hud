import { spawn } from 'node:child_process';

// github issues for the hud's "issues" tab. mirrors discord-feedback-to-issues: the token
// lives only here (never in the wallpaper), the repo must come from a server-side list,
// labels come from a server-side type map, and user text is cleaned before it is sent.
// the wallpaper only ever sends { repo, type, title, body }.

const API = 'https://api.github.com';
const TIMEOUT_MS = 10_000;
const REPO_CACHE_MS = 10 * 60_000;
// strict owner/repo shape; blocks path tricks like "a/b/../../user" in the api url
const REPO_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;
// only issue pages this feature could have produced may be handed to the shell
const ISSUE_URL = /^https:\/\/github\.com\/[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}\/issues\/\d{1,9}$/;
const MAX_BODY = 60_000; // github caps bodies at 65536 chars; leave room for the footer
const MAX_PER_MINUTE = 10; // a stuck key or a rogue client cannot flood a repo

// carries the http status so callers can tell auth problems (expired pat) from
// transient ones. status 0 = network/timeout or a local validation failure.
export class GitHubError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'GitHubError';
    this.status = status;
  }
}

const validRepo = (r) => typeof r === 'string' && REPO_PATTERN.test(r) && !r.includes('..');

// strips control chars (keeps tab/newline), normalizes line endings, trims
const cleanText = (text) => String(text ?? '')
  .replace(/\r\n?/g, '\n')
  // eslint-disable-next-line no-control-regex
  .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
  .trim();
const truncate = (text, max) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

export class GitHub {
  constructor(cfg, log) {
    this.log = log;
    // config first; the env var keeps the pat out of config.json for anyone who prefers that
    this.token = String(cfg.token || process.env.HUD_GITHUB_TOKEN || '').trim();
    this.allowlist = (cfg.repos || []).filter((r) => validRepo(r) || (log(`github: ignoring bad repo "${r}"`), false));
    // type key -> labels. keys are what the wallpaper shows; labels never come from the client.
    this.types = Object.fromEntries(Object.entries(cfg.types || {})
      .filter(([, labels]) => Array.isArray(labels) && labels.every((l) => typeof l === 'string' && l.length > 0 && l.length <= 50)));
    this.baseLabels = (cfg.labels || []).filter((l) => typeof l === 'string' && l);
    this.cache = null; // { at, repos }
    this.recent = [];  // timestamps of recent creates, for the rate limit
    this.inflight = false;
  }

  get configured() { return this.token.length > 0; }

  async #api(method, route, body) {
    let res;
    try {
      res = await fetch(API + route, {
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
    if (!res.ok) {
      // error bodies are small json; cap anyway so logs stay bounded. never log the token.
      const detail = (await res.text().catch(() => '')).slice(0, 300);
      throw new GitHubError(res.status, `github returned ${res.status}: ${detail}`);
    }
    return res.json();
  }

  // repos the tab may file into: the config allowlist when set, otherwise the token owner's
  // own non-archived repos with issues enabled (most recently pushed first, one page of 100).
  async repos(force) {
    if (!this.configured) throw new GitHubError(0, 'no github token configured');
    if (this.allowlist.length) return this.allowlist.map((repo) => ({ repo }));
    if (!force && this.cache && Date.now() - this.cache.at < REPO_CACHE_MS) return this.cache.repos;
    const list = await this.#api('GET', '/user/repos?affiliation=owner&sort=pushed&per_page=100');
    const repos = list
      .filter((r) => !r.archived && r.has_issues && validRepo(r.full_name))
      .map((r) => ({ repo: r.full_name, private: !!r.private }));
    this.cache = { at: Date.now(), repos };
    return repos;
  }

  // creates the issue and resolves { number, url, repo, title }. throws GitHubError with a
  // message that is safe to show in the widget.
  async createIssue({ repo, type, title, body }) {
    if (!this.configured) throw new GitHubError(0, 'no github token configured');
    // re-validate against the server-side list; the client's dropdown is not a control
    const allowed = await this.repos(false);
    if (!validRepo(repo) || !allowed.some((r) => r.repo === repo)) throw new GitHubError(0, 'repo is not in the allowed list');
    if (type != null && type !== '' && !Object.hasOwn(this.types, type)) throw new GitHubError(0, 'unknown issue type');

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
        // labels that do not exist yet are created by github on first use
        labels: [...this.baseLabels, ...(type ? this.types[type] : [])],
      });
      this.recent.push(now);
      this.log(`github: filed ${repo}#${created.number}`);
      return { number: created.number, url: created.html_url, repo, title: cleanTitle };
    } finally {
      this.inflight = false;
    }
  }

  // opens an issue page in the default browser. the url is pattern-checked and passed as a
  // single argv entry with no shell, so nothing but a github issue link can be launched.
  open(url) {
    if (typeof url !== 'string' || !ISSUE_URL.test(url)) return false;
    spawn('explorer.exe', [url], { detached: true, stdio: 'ignore' }).unref();
    return true;
  }
}
