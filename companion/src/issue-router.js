// one api for the hud's "issues" tab over its two backends: github.js (repos on github) and
// local-issues.js (local-only repos, filed into git-bug). a repo belongs to local when the
// local backend lists it; everything else goes to github. a backend that is not set up, or that
// fails while the other answers, never takes the whole tab down.

export class IssueRouter {
  /**
   * Creates the router.
   *
   * @param {{
   *   github: import('./github.js').GitHub,
   *   local: import('./local-issues.js').LocalIssues,
   *   localCount?: () => number,
   *   log?: (msg: string) => void,
   * }} deps - both backends; localCount says how many local repos config.json lists (default:
   *   1 when git-bug is installed, else 0); log gets backend failures the other side covered
   */
  constructor({ github, local, localCount, log }) {
    this.github = github;
    this.local = local;
    this.localCount = localCount || (() => (local.configured ? 1 : 0));
    this.log = log || (() => {});
  }

  /**
   * True when the tab has somewhere to file: a github token, or git-bug plus a listed local repo.
   *
   * @returns {boolean} whether the tab shows the form instead of the setup help
   */
  get configured() {
    return this.github.configured || (this.local.configured && this.localCount() > 0);
  }

  /**
   * Picks the backend that owns a repo.
   *
   * @param {unknown} repo - the widget's repo name
   * @returns {Promise<import('./github.js').GitHub|import('./local-issues.js').LocalIssues>} the owner
   */
  async #owner(repo) {
    return (await this.local.has(repo)) ? this.local : this.github;
  }

  /**
   * Every repo the tab may file into: github's first, then the local ones. When github fails
   * but local repos exist, those are returned and the github error is logged.
   *
   * @param {boolean} force - skip github's repo cache
   * @returns {Promise<Array<{repo: string}>>} the picker's list
   * @throws {Error} github's error when it fails and there are no local repos
   * @example
   * await issues.repos(false);
   */
  async repos(force) {
    const local = this.local.configured ? await this.local.repos(force) : [];
    if (!this.github.configured) {
      if (local.length) return local;
      return this.github.repos(force); // throws "no github token configured", as before
    }
    try {
      return [...(await this.github.repos(force)), ...local];
    } catch (e) {
      if (!local.length) throw e;
      this.log(`issues: github repos unavailable (${e.message}); listing local repos only`);
      return local;
    }
  }

  /**
   * Labels the picker offers for a repo, from the backend that owns it.
   *
   * @param {unknown} repo - the widget's repo name
   * @param {boolean} force - skip the label cache
   * @returns {Promise<Array<{name: string, color: string, description: string}>>} the labels
   * @example
   * await issues.labels('local/print-o-matic', false);
   */
  async labels(repo, force) {
    return (await this.#owner(repo)).labels(/** @type {string} */ (repo), force);
  }

  /**
   * Files an issue with the backend that owns its repo.
   *
   * @param {{repo: unknown, labels?: unknown, title?: unknown, body?: unknown}} m - the widget's request
   * @returns {Promise<object>} the backend's filed issue: { number, url } for github, { id, local } for local
   * @throws {Error} the backend's error
   * @example
   * await issues.createIssue({ repo: 'local/print-o-matic', labels: [], title: 'jam', body: '' });
   */
  async createIssue(m) {
    return (await this.#owner(m.repo)).createIssue(/** @type {never} */ (m));
  }

  /**
   * Open/closed state of remembered issues: numbered refs go to github, id refs to local.
   * A side that fails is logged and left out; the widget keeps those cards as they are.
   *
   * @param {unknown} refs - [{ repo, number }] or [{ repo, id }] from the widget
   * @returns {Promise<Array<object>>} both sides' states
   * @example
   * await issues.issueStates([{ repo: 'octo/a', number: 3 }, { repo: 'local/x', id: '92fc429' }]);
   */
  async issueStates(refs) {
    const list = Array.isArray(refs) ? refs : [];
    const local = list.filter((r) => r && typeof r.id === 'string');
    const remote = list.filter((r) => r && typeof r.id !== 'string');
    /**
     * Asks one backend, or answers nothing when it has no refs or fails.
     *
     * @param {{issueStates: (refs: unknown) => Promise<Array<object>>}} backend - github or local
     * @param {Array<object>} wanted - its refs
     * @param {string} name - for the log line
     * @returns {Promise<Array<object>>} its states
     */
    const ask = async (backend, wanted, name) => {
      if (!wanted.length) return [];
      try { return await backend.issueStates(wanted); }
      catch (e) { this.log(`issues: ${name} states unknown: ${e.message}`); return []; }
    };
    const [a, b] = await Promise.all([ask(this.github, remote, 'github'), ask(this.local, local, 'local')]);
    return [...a, ...b];
  }

  /**
   * Opens a filed issue: a github url in the browser, a local { repo, id } with git-bug.
   *
   * @param {{url?: unknown, repo?: unknown, id?: unknown}} m - the widget's gh.open message
   * @returns {Promise<boolean>} true when something was launched
   * @example
   * await issues.open({ repo: 'local/print-o-matic', id: '92fc429' });
   */
  async open(m) {
    if (typeof m.url === 'string') return this.github.open(m.url);
    return this.local.open({ repo: m.repo, id: m.id });
  }
}
