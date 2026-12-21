import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { FilingGuard, prepareIssue } from './issue-guards.js';

// issues for repos with no github remote, for the hud's "issues" tab. backed by git-bug
// (companion/runtime/git-bug, downloaded by install.ps1), which stores each issue inside the
// repo's own git data under refs/bugs: nothing leaves the machine, and a plain git push never
// sends them. same contract as github.js: the repo must come from the server-side list, labels
// must be known for that repo, text is cleaned, filing is one at a time and capped per minute.
// every command runs with an argv array (no shell). the body goes in as -m, never -F: with -F
// git-bug ignores -t, takes the body's first line as the title and drops lines starting with '#'.

// "local/<folder>": the checkout's folder name, with no path tricks
const LOCAL_REPO = /^local\/[A-Za-z0-9._-]{1,100}$/;
// git-bug's human id (7 hex) up to its full id (64 hex)
const ISSUE_ID = /^[0-9a-f]{7,64}$/;
const RUN_TIMEOUT_MS = 15_000;
const MAX_STATE_CHECKS = 20;
// the body is an argv entry, and a windows command line holds 32767 chars in all
const MAX_LOCAL_BODY = 25_000;
const LABEL_COLOR = '888888';
// git-bug has no per-repo label list; these are offered in every local repo, beside the labels
// its issues already use, so the drafting model has the same kinds to pick from as on github
const DEFAULT_LABELS = ['bug', 'feature', 'documentation', 'testing', 'question', 'research', 'priority:high', 'priority:low'];

/**
 * Tells whether a value is a local repo name in local/<folder> form.
 *
 * @param {unknown} r - any value
 * @returns {boolean} true for "local/" plus a safe folder name
 * @example
 * validLocalRepo('local/home-server'); // true
 */
export const validLocalRepo = (r) => typeof r === 'string' && LOCAL_REPO.test(r) && !r.includes('..');

/**
 * Turns config.json's github.localRepos (folder paths) into the repos the tab may file into.
 * Each must be a git checkout with a safe folder name; the first of two same-named folders wins.
 * Every skipped entry is logged with the reason.
 *
 * @param {unknown} paths - the setting as read from config.json
 * @param {{isCheckout?: (dir: string) => boolean, log: (msg: string) => void}} deps - checkout test
 *   (default: the folder holds .git) and the companion log
 * @returns {Array<{repo: string, dir: string}>} "local/<folder>" and its absolute dir, in setting order
 * @example
 * resolveLocalRepos(['C:/p/print-o-matic'], { log }); // [{ repo: 'local/print-o-matic', dir: 'C:\\p\\print-o-matic' }]
 */
export function resolveLocalRepos(paths, { isCheckout = (dir) => fs.existsSync(path.join(dir, '.git')), log }) {
  const out = [];
  for (const p of Array.isArray(paths) ? paths : []) {
    if (typeof p !== 'string' || !p.trim()) { log('local-issues: ignoring a github.localRepos entry that is not a path'); continue; }
    const dir = path.resolve(p.trim());
    const repo = `local/${path.basename(dir)}`;
    if (!validLocalRepo(repo)) { log(`local-issues: ignoring ${dir}: folder name must be letters, digits, ".", "_" or "-"`); continue; }
    if (!isCheckout(dir)) { log(`local-issues: ignoring ${dir}: not a git checkout (run git init there first)`); continue; }
    if (out.some((r) => r.repo === repo)) { log(`local-issues: ignoring ${dir}: same folder name as another local repo`); continue; }
    out.push({ repo, dir });
  }
  return out;
}

// a failure the widget can show as is. status 0: nothing remote was involved
/**
 * Wraps a logger so each distinct line is written once, for warnings a frequent call would repeat.
 *
 * @param {(msg: string) => void} log - the logger to wrap
 * @returns {(msg: string) => void} a logger that drops lines it has already written
 * @example
 * const warn = logOnce(log); warn('skip x'); warn('skip x'); // logged once
 */
export function logOnce(log) {
  const seen = new Set();
  return (msg) => { if (!seen.has(msg)) { seen.add(msg); log(msg); } };
}

/**
 * Cuts a body so it stays under a length once windows argv quoting has escaped it.
 *
 * @param {unknown} body - the raw body from the widget
 * @param {number} max - the escaped length allowed
 * @returns {unknown} the body, shortened when it is a string that would escape past max
 * @remarks node turns each " into \" and doubles backslashes before a quote; counting every quote
 *   and backslash twice is a safe upper bound
 * @example
 * fitEscaped('"'.repeat(10), 12); // 6 quote marks
 */
function fitEscaped(body, max) {
  if (typeof body !== 'string') return body;
  let weight = 0;
  for (let i = 0; i < body.length; i++) {
    weight += body[i] === '"' || body[i] === '\\' ? 2 : 1;
    if (weight > max) return `${body.slice(0, i - 1)}…`; // the marker takes the place of the last char
  }
  return body;
}

/**
 * Reads the label settings from the config.json github section.
 *
 * @param {{labels?: unknown, localLabels?: unknown}} cfg - the github section
 * @returns {{baseLabels: string[], defaultLabels: string[]}} labels for every issue, and the set offered for local repos
 */
function labelSettings(cfg) {
  const strings = (a) => a.filter((l) => typeof l === 'string' && l);
  return {
    baseLabels: strings(Array.isArray(cfg.labels) ? cfg.labels : []),
    defaultLabels: [...new Set(strings(Array.isArray(cfg.localLabels) ? cfg.localLabels : DEFAULT_LABELS))],
  };
}

export class LocalIssuesError extends Error {
  /**
   * Creates an error whose message is safe to show in the widget.
   *
   * @param {string} message - what went wrong and what to do about it
   */
  constructor(message) {
    super(message);
    this.name = 'LocalIssuesError';
    this.status = 0;
  }
}

/**
 * Runs a command without a shell and resolves its stdout.
 *
 * @param {string} cmd - the executable
 * @param {string[]} args - its arguments, one argv entry each
 * @param {{cwd: string, input?: string}} o - working directory and optional stdin text
 * @returns {Promise<string>} stdout
 * @throws {Error} on a non-zero exit or timeout, with the command's stderr on err.stderr
 * @example
 * const json = await runCommand(exe, ['bug', '--format', 'json'], { cwd: dir });
 */
function runCommand(cmd, args, { cwd, input }) {
  return new Promise((resolve, reject) => {
    const child = execFile(cmd, args, { cwd, timeout: RUN_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024, windowsHide: true, encoding: 'utf8' }, (err, stdout, stderr) => {
      if (err) reject(Object.assign(err, { stderr: String(stderr || '') }));
      else resolve(String(stdout));
    });
    child.stdin.end(input ?? '');
  });
}

/**
 * First line of a failed command's stderr, capped, for logs and widget messages.
 *
 * @param {unknown} err - what the runner threw
 * @returns {string} a short reason
 * @example
 * reason(Object.assign(new Error('x'), { stderr: 'Error: boom\nmore' })); // 'Error: boom'
 */
const reason = (err) => {
  const e = /** @type {{stderr?: string, message?: string}} */ (err || {});
  return String(e.stderr || e.message || 'unknown error').trim().split('\n')[0].slice(0, 200);
};

export class LocalIssues {
  /**
   * Creates the local issues backend.
   *
   * @param {{labels?: string[], localLabels?: string[]}} cfg - config.json github section:
   *   labels go on every issue, localLabels replaces the default label set offered for local repos
   * @param {{
   *   exe: string,
   *   listRepos: () => Promise<Array<{repo: string, dir: string}>>,
   *   run?: (cmd: string, args: string[], o: {cwd: string, input?: string}) => Promise<string>,
   *   launch?: (dir: string, args: string[]) => void,
   *   exists?: (p: string) => boolean,
   *   log: (msg: string) => void,
   * }} deps - the git-bug binary, the local-only checkouts, and replaceable process helpers
   */
  constructor(cfg, deps) {
    this.exe = deps.exe;
    this.listRepos = deps.listRepos;
    this.run = deps.run || runCommand;
    this.launch = deps.launch || /**
     * Opens a console window of its own that stays open after git-bug prints the issue.
     *
     * @param {string} dir - checkout dir to run in
     * @param {string[]} args - git-bug arguments
     * @returns {void}
     */ ((dir, args) => {
      spawn('cmd.exe', ['/k', this.exe, ...args], { cwd: dir, detached: true, stdio: 'ignore' }).unref();
    });
    this.exists = deps.exists || fs.existsSync;
    this.log = deps.log;
    ({ baseLabels: this.baseLabels, defaultLabels: this.defaultLabels } = labelSettings(cfg));
    this.guard = new FilingGuard();
  }

  /**
   * Applies a reloaded config.json github section: the labels put on every issue and the set offered.
   *
   * @param {{labels?: unknown, localLabels?: unknown}} cfg - the github section
   * @returns {boolean} true when either label setting changed
   * @example
   * if (local.reconfigure(loadConfig().github)) broadcast({ t: 'gh.configured', on: true });
   */
  reconfigure(cfg) {
    const next = labelSettings(cfg);
    const changed = JSON.stringify(next) !== JSON.stringify({ baseLabels: this.baseLabels, defaultLabels: this.defaultLabels });
    ({ baseLabels: this.baseLabels, defaultLabels: this.defaultLabels } = next);
    return changed;
  }

  /**
   * Whether the git-bug binary is installed.
   *
   * @returns {boolean} true when the exe exists
   */
  get configured() { return this.exists(this.exe); }

  /**
   * Local-only checkouts with a valid name, as "local/<folder>" -> checkout dir.
   *
   * @returns {Promise<Map<string, string>>} repo name -> dir
   * @throws {LocalIssuesError} when git-bug is not installed
   */
  async #dirs() {
    if (!this.configured) throw new LocalIssuesError('git-bug is not installed: run install.ps1 to download it');
    const list = await this.listRepos();
    return new Map(list.filter((r) => r && validLocalRepo(r.repo) && typeof r.dir === 'string').map((r) => [r.repo, r.dir]));
  }

  /**
   * Checkout dir of a repo the tab may file into.
   *
   * @param {unknown} repo - the widget's repo name
   * @returns {Promise<string>} the checkout dir
   * @throws {LocalIssuesError} when the repo is not a listed local repo
   */
  async #dirOf(repo) {
    const dir = validLocalRepo(repo) ? (await this.#dirs()).get(/** @type {string} */ (repo)) : undefined;
    if (!dir) throw new LocalIssuesError('repo is not in the allowed list');
    return dir;
  }

  /**
   * Every issue in a checkout, from one git-bug list call.
   *
   * @param {string} dir - checkout dir
   * @returns {Promise<Array<{id: string, status: string, labels: string[]}>>} the issues
   * @throws {Error} when git-bug fails
   */
  async #bugs(dir) {
    const parsed = JSON.parse(await this.run(this.exe, ['bug', '--format', 'json'], { cwd: dir }));
    return (Array.isArray(parsed) ? parsed : []).map((b) => ({
      id: String(b?.id || ''),
      status: b?.status === 'closed' ? 'closed' : 'open',
      labels: Array.isArray(b?.labels) ? b.labels.filter((l) => typeof l === 'string') : [],
    }));
  }

  /**
   * Repos the tab may file into: every local-only checkout.
   *
   * @param {boolean} _force - unused; the list is read fresh every time
   * @returns {Promise<Array<{repo: string, local: true}>>} the repos, in listing order
   * @throws {LocalIssuesError} when git-bug is not installed
   * @example
   * await local.repos(false); // [{ repo: 'local/home-server', local: true }]
   */
  async repos(_force) {
    return [...(await this.#dirs()).keys()].map((repo) => ({ repo, local: true }));
  }

  /**
   * Tells whether a repo name is one of the local repos.
   *
   * @param {unknown} repo - the widget's repo name
   * @returns {Promise<boolean>} true when this backend owns the repo
   * @example
   * if (await local.has(m.repo)) return local.createIssue(m);
   */
  async has(repo) {
    if (!validLocalRepo(repo) || !this.configured) return false;
    return (await this.#dirs()).has(/** @type {string} */ (repo));
  }

  /**
   * Labels the picker offers for a local repo: the default set plus labels its issues already use.
   *
   * @param {unknown} repo - the widget's repo name
   * @param {boolean} _force - unused; read fresh every time
   * @returns {Promise<Array<{name: string, color: string, description: string}>>} each label once
   * @throws {LocalIssuesError} when the repo is not listed or git-bug cannot list its issues
   * @example
   * (await local.labels('local/home-server', false)).map((l) => l.name);
   */
  async labels(repo, _force) {
    const dir = await this.#dirOf(repo);
    let used = [];
    try { used = (await this.#bugs(dir)).flatMap((b) => b.labels); }
    catch (e) { throw new LocalIssuesError(`git-bug could not list issues in ${repo}: ${reason(e)}`); }
    return [...new Set([...this.defaultLabels, ...used])]
      .filter((l) => l.length <= 50)
      .map((name) => ({ name, color: LABEL_COLOR, description: '' }));
  }

  /**
   * Files a new issue with git-bug, creating the repo's git-bug identity from its git name and
   * email on first use, then adds the labels.
   *
   * @param {{repo: unknown, labels?: unknown, title?: unknown, body?: unknown}} input - the widget's request
   * @returns {Promise<{repo: string, id: string, title: string, local: true}>} the filed issue (7-hex id)
   * @throws {LocalIssuesError|import('./issue-guards.js').IssueInputError} on a bad request, a
   *   git-bug failure, or labels that could not be added after the issue was filed
   * @example
   * await local.createIssue({ repo: 'local/home-server', labels: ['bug'], title: 'fan loud', body: '' });
   */
  async createIssue({ repo, labels, title, body }) {
    const dir = await this.#dirOf(repo);
    // the cap is on the escaped length: windows quoting can double a quote-heavy body
    const issue = prepareIssue({ labels, title, body: fitEscaped(body, MAX_LOCAL_BODY) }, { maxBody: MAX_LOCAL_BODY });
    if (issue.labels.length) {
      // only labels this repo offers; a typo would otherwise start a new label silently
      const known = new Set((await this.labels(repo, false)).map((l) => l.name));
      const unknown = issue.labels.find((l) => !known.has(l));
      if (unknown) throw new LocalIssuesError(`label "${unknown}" does not exist in ${repo}`);
    }

    return this.guard.run(async () => {
      const id = await this.#newBug(dir, issue);
      const all = [...new Set([...this.baseLabels, ...issue.labels])];
      if (all.length) {
        try { await this.run(this.exe, ['bug', 'label', 'new', id, ...all], { cwd: dir }); }
        catch (e) {
          this.log(`local-issues: labels on ${repo}#${id} failed: ${reason(e)}`);
          throw new LocalIssuesError(`issue ${id} was filed without its labels (${reason(e)}); add them with git-bug bug label new ${id}`);
        }
      }
      this.log(`local-issues: filed ${repo}#${id}`);
      return { repo: /** @type {string} */ (repo), id, title: issue.title, local: true };
    });
  }

  /**
   * Runs git-bug bug new; on "No identity is set" creates the identity once and retries.
   *
   * @param {string} dir - checkout dir
   * @param {{title: string, body: string}} issue - cleaned title and body
   * @returns {Promise<string>} the new issue's 7-hex id
   * @throws {LocalIssuesError} when git-bug fails or prints no id
   */
  async #newBug(dir, issue) {
    const args = ['bug', 'new', '--non-interactive', '-t', issue.title, '-m', issue.body];
    let out;
    try {
      out = await this.run(this.exe, args, { cwd: dir });
    } catch (e) {
      if (!/No identity is set/i.test(reason(e))) throw new LocalIssuesError(`git-bug could not file the issue: ${reason(e)}`);
      await this.#createIdentity(dir);
      try { out = await this.run(this.exe, args, { cwd: dir }); }
      catch (e2) { throw new LocalIssuesError(`git-bug could not file the issue: ${reason(e2)}`); }
    }
    const m = /^([0-9a-f]{7,64}) created/m.exec(out);
    if (!m) throw new LocalIssuesError('git-bug filed the issue but printed no id; check git-bug bug in the repo');
    return m[1];
  }

  /**
   * Creates the repo's git-bug identity from its git user.name and user.email.
   *
   * @param {string} dir - checkout dir
   * @returns {Promise<void>}
   * @throws {LocalIssuesError} when git has no user.name or git-bug refuses the identity
   */
  async #createIdentity(dir) {
    /**
     * Reads one git config value in the checkout.
     *
     * @param {string} key - config key, e.g. user.name
     * @returns {Promise<string>} the value, or '' when unset
     */
    const read = async (key) => {
      try { return (await this.run('git', ['config', key], { cwd: dir })).trim(); } catch { return ''; }
    };
    const name = await read('user.name');
    const email = await read('user.email');
    if (!name) throw new LocalIssuesError('git-bug needs an identity: set git config user.name in the repo, then file again');
    try { await this.run(this.exe, ['user', 'new', '--non-interactive', '-n', name, '-e', email], { cwd: dir }); }
    catch (e) { throw new LocalIssuesError(`git-bug could not create an identity: ${reason(e)}`); }
    this.log(`local-issues: created git-bug identity in ${dir}`);
  }

  /**
   * Open/closed state of issues the widget filed. One list call per repo; an id no longer in
   * the list is "gone". Malformed refs, unknown repos, and repos whose list fails are left out.
   *
   * @param {unknown} refs - [{ repo, id }] from the widget
   * @returns {Promise<Array<{repo: string, id: string, state: 'open'|'closed'|'gone'}>>} states, in ref order
   * @example
   * await local.issueStates([{ repo: 'local/home-server', id: '92fc429' }]);
   */
  async issueStates(refs) {
    const dirs = await this.#dirs();
    const wanted = (Array.isArray(refs) ? refs : [])
      .filter((x) => x && dirs.has(x.repo) && typeof x.id === 'string' && ISSUE_ID.test(x.id))
      .slice(0, MAX_STATE_CHECKS);
    const lists = new Map();
    for (const repo of new Set(wanted.map((x) => x.repo))) {
      try { lists.set(repo, await this.#bugs(dirs.get(repo))); }
      catch (e) { this.log(`local-issues: states in ${repo} unknown: ${reason(e)}`); }
    }
    return wanted.filter((x) => lists.has(x.repo)).map(({ repo, id }) => {
      const bug = lists.get(repo).find((b) => b.id.startsWith(id));
      return { repo, id, state: bug ? bug.status : 'gone' };
    });
  }

  /**
   * Shows an issue with git-bug in a console window in its repo.
   *
   * @param {unknown} ref - { repo, id } from the widget
   * @returns {Promise<boolean>} true when a window was launched
   * @example
   * await local.open({ repo: 'local/home-server', id: '92fc429' });
   */
  async open(ref) {
    const r = /** @type {{repo?: unknown, id?: unknown}} */ (ref || {});
    if (typeof r.id !== 'string' || !ISSUE_ID.test(r.id) || !validLocalRepo(r.repo)) return false;
    const dir = (await this.#dirs()).get(/** @type {string} */ (r.repo));
    if (!dir) return false;
    this.launch(dir, ['bug', 'show', r.id]);
    return true;
  }
}
