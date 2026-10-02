/*
 * Settings sheet of the todo widget (issue #14): what Todo, Notes and Issues are connected to,
 * and the GitHub setup of the Issues tab.
 *
 *   - status line: "GitHub ok as <login>, N repos", or the problem in plain words
 *   - connections: token set or not, the login and scopes GitHub reports for it, rate limit
 *     left, repos, and the local filer model (running / idle / off) with its model file
 *   - Test connection: the companion checks the stored token with GitHub (gh.check); the token
 *     itself never reaches this page
 *   - Replace token: write-only, through /widget-config/github (secrets come back as { set })
 *   - repos and default labels: add and remove, each with Undo in a toast
 *
 * The companion applies a changed github section at once (server.js), so no restart is needed.
 */
HUD.todoSettings = (function () {
  const { $, h } = HUD;
  // the owner/repo shape github.js accepts; anything else is refused before it is written
  const REPO = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;
  const MAX_LABEL = 50;
  const LLM_STATES = {
    ready: 'Running',
    starting: 'Running (loading the model)',
    asleep: 'Idle (unloaded from the GPU until the next draft)',
    off: 'Off',
    error: 'Off (it kept failing)',
  };
  const ABOUT = 'Todo is a checklist of tasks and subtasks, and Notes holds sticky notes. Both are saved by the companion in '
    + 'companion/data/store.json on this PC, so every HUD you open shows the same lists. Issues files a GitHub issue into one of '
    + 'your repos: the companion holds the token and talks to GitHub, and a local filer model on this PC turns one sentence '
    + '(typed, or spoken with the voice.chord key) into a draft. The token, the repo list and the default labels live in '
    + 'companion/config.json; the token never comes back to this page. Drafts and recently filed issues live in store.json.';

  /**
   * @typedef {{configured: boolean, ok: boolean, login: string|null, kind: 'classic'|'fine-grained'|null, scopes: string[]|null,
   *   rate: {remaining: number, limit: number, reset: number}|null, repos: number|null, allowlist: boolean, problem: string}} GitHubCheck
   * @typedef {{status: string, reason: string, model?: string}} FilerState
   */

  /** @type {{github: GitHubCheck, llm: FilerState|null}|null} */
  let conn = null;      // the last gh.check answer
  let checking = false;
  let checkSeq = 0;     // a newer check (token replaced meanwhile) wins over an older answer
  /** @type {FilerState} */
  let filer = { status: 'off', reason: '' }; // live, from the state snapshot and llm.status
  /** @type {Record<string, unknown>|null} */
  let values = null;    // the github section of config.json, token masked as { set }
  let loadError = '';
  /** @type {HTMLElement|null} */
  let root = null;      // the sheet's own area while the sheet is open
  /** @type {Array<() => void>} */
  let editors = [];     // redraw functions of the list editors

  /**
   * Builds the sheet's status line from the last check.
   *
   * @returns {{state: 'ok'|'warn'|'off', text: string}} the status
   */
  function status() {
    if (!HUD.isConnected()) return { state: 'off', text: 'Companion offline: start it with start-companion.vbs' };
    if (!conn) return { state: 'warn', text: checking ? 'Checking GitHub…' : 'GitHub not checked yet: press Test connection' };
    const g = conn.github;
    if (g.ok) return { state: 'ok', text: `GitHub ok as ${g.login}, ${plural(g.repos || 0, 'repo')}` };
    return { state: g.configured ? 'warn' : 'off', text: g.problem || 'The GitHub check failed: press Test connection again' };
  }

  /**
   * Writes a count with its noun.
   *
   * @param {number} n - the count
   * @param {string} noun - singular noun
   * @returns {string} e.g. "1 repo", "3 repos"
   */
  const plural = (n, noun) => `${n} ${noun}${n === 1 ? '' : 's'}`;

  /**
   * Asks the companion to check the stored token with GitHub, then repaints.
   *
   * @returns {Promise<void>} resolves once the answer (or the timeout) is in
   */
  async function check() {
    const seq = ++checkSeq;
    checking = true;
    paint();
    const r = await HUD.request({ t: 'gh.check' }, 20000);
    if (seq !== checkSeq) return;
    checking = false;
    if (r && r.github && typeof r.github === 'object') {
      conn = { github: r.github, llm: r.llm && typeof r.llm === 'object' ? r.llm : null };
    } else {
      const problem = r ? 'The companion does not know this check yet: restart it to update it.' : 'No answer from the companion: is it running?';
      conn = { github: { configured: true, ok: false, login: null, kind: null, scopes: null, rate: null, repos: null, allowlist: false, problem }, llm: null };
    }
    paint();
  }

  /**
   * Reads the github section of config.json (token masked), then redraws.
   *
   * @returns {Promise<void>} resolves once read or failed
   */
  async function load() {
    try { values = await HUD.widgets.readConfig('github'); loadError = ''; } catch (e) { values = null; loadError = e instanceof Error ? e.message : String(e); }
    redraw();
  }

  /**
   * Writes one field of the github section and redraws from the answer.
   *
   * @param {string} field - repos, labels or token
   * @param {unknown} value - the new value
   * @param {string} what - what is being saved, for the error toast
   * @returns {Promise<boolean>} true when saved
   */
  async function write(field, value, what) {
    try {
      values = await HUD.widgets.writeConfig('github', { [field]: value });
      redraw();
      return true;
    } catch (e) {
      HUD.toast(`Could not save ${what}`, { kind: 'error', reason: e instanceof Error ? e.message : String(e) });
      return false;
    }
  }

  /**
   * Returns a list field of the loaded section.
   *
   * @param {string} field - repos or labels
   * @returns {string[]} its values; empty before the section is loaded
   */
  const listOf = (field) => (values && Array.isArray(values[field]) ? values[field].filter((v) => typeof v === 'string') : []);

  /**
   * Tells whether config.json holds a token.
   *
   * @returns {boolean|null} null until the section is loaded
   */
  const tokenSet = () => (values && values.token && typeof values.token === 'object' ? !!values.token.set : null);

  /**
   * Redraws everything that shows the loaded section or the last check.
   *
   * @returns {void}
   */
  function redraw() {
    for (const draw of editors) draw();
    paint();
  }

  // ---------------------------------------------------------------- connections

  /**
   * Builds one label / value row.
   *
   * @param {string} label - the label
   * @param {string} value - the value, plain text
   * @returns {HTMLElement} the row
   */
  const row = (label, value) => h('div', { class: 'settings-row' }, h('span', { class: 'settings-label' }, label), h('span', { class: 'settings-control todo-conn-val' }, value));

  /**
   * Describes the token: set or not, and where from.
   *
   * @returns {string} plain text
   */
  function tokenText() {
    const g = conn && conn.github;
    const kind = g && g.kind ? ` (${g.kind} token)` : '';
    if (tokenSet()) return `Token set in config.json${kind}`;
    if (g && g.configured) return `Token set by the HUD_GITHUB_TOKEN variable${kind}`;
    return tokenSet() === false || (g && !g.configured) ? 'No token' : 'Reading…';
  }

  /**
   * Describes the token's scopes.
   *
   * @param {GitHubCheck|null} g - the last check
   * @returns {string} plain text
   */
  function scopesText(g) {
    if (!g || !g.login) return checking ? 'Checking…' : 'Unknown until the token signs in';
    if (g.kind === 'fine-grained') return 'Not listed by GitHub for fine-grained tokens; it needs Issues read and write on your repos';
    return g.scopes && g.scopes.length ? g.scopes.join(', ') : 'none';
  }

  /**
   * Describes the rate limit left.
   *
   * @param {GitHubCheck|null} g - the last check
   * @returns {string} plain text
   */
  function rateText(g) {
    if (!g || !g.rate) return checking ? 'Checking…' : 'Unknown';
    const at = new Date(g.rate.reset * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    return `${g.rate.remaining} of ${g.rate.limit} requests left this hour, full again at ${at}`;
  }

  /**
   * Describes the repos the Issues tab files into.
   *
   * @param {GitHubCheck|null} g - the last check
   * @returns {string} plain text
   */
  function reposText(g) {
    const listed = listOf('repos').length;
    if (listed) return `${plural(listed, 'repo')}, from the list below`;
    if (g && g.repos != null) return `${plural(g.repos, 'repo')}: every repo the token can reach (the list below is empty)`;
    return 'Every repo the token can reach (the list below is empty)';
  }

  /**
   * Describes the local filer model: running, idle or off, and its model file.
   *
   * @returns {string} plain text
   */
  function filerText() {
    const model = conn && conn.llm && conn.llm.model ? ` · ${conn.llm.model}` : '';
    const state = LLM_STATES[filer.status] || 'Off';
    const why = (filer.status === 'off' || filer.status === 'error') && filer.reason ? `: ${filer.reason}` : '';
    return `${state}${why}${model}`;
  }

  /**
   * Fills the connections block from the last check and the live filer state.
   *
   * @returns {void}
   */
  function paint() {
    const box = root && root.isConnected ? root.querySelector('.todo-conn') : null;
    if (!box) return;
    const g = conn ? conn.github : null;
    box.replaceChildren(
      row('GitHub token', tokenText()),
      row('Signed in as', g && g.login ? g.login : checking ? 'Checking…' : g ? 'Not signed in' : 'Not checked yet'),
      row('Scopes', scopesText(g)),
      row('Rate limit', rateText(g)),
      row('Repos', reposText(g)),
      row('Local filer model', filerText()));
    const tokenBox = root.querySelector('#todo-token');
    if (tokenBox) tokenBox.placeholder = tokenSet() ? 'A token is set: paste a new one to replace it' : 'Paste a GitHub token';
  }

  // ---------------------------------------------------------------- editing

  /**
   * Runs an action on Enter in a text box, on both key paths: a browser Enter, and the
   * 'sheet-enter' event the sheet sends for a relayed Enter (wallpaper engine).
   *
   * @param {HTMLInputElement} input - the box
   * @param {() => void} fn - the action
   * @returns {void}
   */
  function onEnter(input, fn) {
    input.addEventListener('keydown', /** @param {KeyboardEvent} e - the key @returns {void} */ (e) => { if (e.key === 'Enter') { e.preventDefault(); fn(); } });
    input.addEventListener('sheet-enter', fn);
  }

  /**
   * Saves a pasted token: write-only, so the box is emptied before anything else happens.
   *
   * @returns {Promise<void>} resolves once saved (and a check started) or refused
   */
  async function saveToken() {
    const input = $('#todo-token');
    if (!input) return;
    const token = input.value.trim();
    input.value = '';
    if (!token) { HUD.toast('Paste a token first', { kind: 'error', reason: 'the box was empty, so nothing changed' }); return; }
    if (!(await write('token', token, 'the token'))) return;
    HUD.toast('Token replaced: testing it now');
    check();
  }

  /**
   * Builds an editor for a list field: its values with remove buttons, and a box to add one.
   * Adding and removing each show a toast with Undo.
   *
   * @param {{field: string, cls: string, inputId: string, placeholder: string, empty: string, what: string,
   *   validate: (v: string) => string, after?: () => void}} o - field: repos or labels; cls: class of
   *   the editor; inputId: id of the add box; empty: text for an empty list; what: the list's name in
   *   toasts; validate: '' for a good value, else why it was refused; after: runs after each save
   * @returns {HTMLElement} the editor
   */
  function listEditor(o) {
    const ul = h('ul', { class: 'todo-cfg-list' });
    const empty = h('p', { class: 'settings-note todo-cfg-empty' });
    const input = h('input', { id: o.inputId, class: 'settings-text hud-input', placeholder: o.placeholder, spellcheck: 'false', autocomplete: 'off' });

    /**
     * Saves the list, then runs the editor's after-hook.
     *
     * @param {string[]} next - the new list
     * @returns {Promise<boolean>} true when saved
     */
    const save = async (next) => {
      const ok = await write(o.field, next, o.what);
      if (ok && o.after) o.after();
      return ok;
    };

    /**
     * Adds what is typed in the box.
     *
     * @returns {Promise<void>} resolves once saved or refused
     */
    async function add() {
      const v = input.value.trim();
      if (!v) return;
      const why = o.validate(v);
      if (why) { HUD.toast(`${v} was not added`, { kind: 'error', reason: why }); return; }
      if (listOf(o.field).includes(v)) { HUD.toast(`${v} is already in ${o.what}`); input.value = ''; return; }
      if (!(await save([...listOf(o.field), v]))) return;
      input.value = '';
      HUD.toast(`Added ${v}`, { undo: /** @returns {void} takes it out again */ () => { save(listOf(o.field).filter((x) => x !== v)); } });
    }

    /**
     * Removes one value; Undo puts it back in its place.
     *
     * @param {number} i - its index
     * @returns {Promise<void>} resolves once saved
     */
    async function removeAt(i) {
      const cur = listOf(o.field), v = cur[i];
      if (v === undefined || !(await save(cur.filter((_, j) => j !== i)))) return;
      HUD.toast(`Removed ${v}`, {
        undo: /** @returns {void} puts it back where it was */ () => {
          const now = listOf(o.field);
          if (!now.includes(v)) save([...now.slice(0, i), v, ...now.slice(i)]);
        },
      });
    }

    /**
     * Redraws the values from the loaded section.
     *
     * @returns {void}
     */
    function draw() {
      const list = listOf(o.field);
      ul.replaceChildren(...list.map((v, i) => h('li', {},
        h('span', { class: 'todo-cfg-name' }, v),
        h('button', { class: 'bar-btn icon todo-cfg-del', type: 'button', title: `Remove ${v}`, 'aria-label': `Remove ${v}`, onclick: /** @returns {void} */ () => { removeAt(i); } }, '✕'))));
      empty.textContent = loadError ? `Could not read companion/config.json: ${loadError}` : values ? (list.length ? '' : o.empty) : 'Reading…';
      empty.classList.toggle('hidden', !empty.textContent);
    }
    editors.push(draw);
    onEnter(input, /** @returns {void} */ () => { add(); });
    draw();
    return h('div', { class: `todo-cfg ${o.cls}` }, ul, empty,
      h('div', { class: 'todo-cfg-row' }, input, h('button', { class: 'bar-btn todo-cfg-add', type: 'button', onclick: /** @returns {void} */ () => { add(); } }, 'Add')));
  }

  /**
   * Fills the sheet's own area; runs each time the sheet opens.
   *
   * @param {HTMLElement} el - the area
   * @returns {void}
   */
  function render(el) {
    root = el;
    editors = [];
    const token = h('input', { id: 'todo-token', class: 'settings-text hud-input', type: 'password', autocomplete: 'new-password', spellcheck: 'false', 'aria-label': 'New GitHub token' });
    onEnter(token, /** @returns {void} */ () => { saveToken(); });
    el.append(
      h('p', { class: 'settings-note todo-about' }, ABOUT),
      h('h3', { class: 'settings-group' }, 'Connections'),
      h('div', { class: 'todo-conn' }),
      h('div', { class: 'todo-cfg-row' }, h('button', { class: 'bar-btn settings-test todo-test', type: 'button', onclick: /** @returns {void} */ () => { check(); } }, 'Test connection')),
      h('h3', { class: 'settings-group' }, 'Replace token'),
      h('div', { class: 'todo-cfg-row' }, token, h('button', { class: 'bar-btn todo-token-save', type: 'button', onclick: /** @returns {void} */ () => { saveToken(); } }, 'Save')),
      h('p', { class: 'settings-note' }, 'Write-only: the token is stored in companion/config.json and never shown again. Use a fine-grained token with Issues read and write on your repos.'),
      h('h3', { class: 'settings-group' }, 'Repos'),
      listEditor({
        field: 'repos', cls: 'todo-repos', inputId: 'todo-repo-add', placeholder: 'owner/name', what: 'the repo list',
        empty: 'Empty: the Issues tab offers every repo the token can reach.',
        validate: /** @param {string} v - typed value @returns {string} why it is refused, '' when good */ (v) => (REPO.test(v) && !v.includes('..') ? '' : 'Write it as owner/name, for example octo/desktop-hud.'),
        after: /** @returns {void} the repo count in the status line changes */ () => { check(); },
      }),
      h('h3', { class: 'settings-group' }, 'Default labels'),
      listEditor({
        field: 'labels', cls: 'todo-labels', inputId: 'todo-label-add', placeholder: 'label name', what: 'the default labels',
        empty: 'None: each issue gets only the labels picked for it.',
        validate: /** @param {string} v - typed value @returns {string} why it is refused, '' when good */ (v) => (v.length <= MAX_LABEL ? '' : `A label has at most ${MAX_LABEL} characters.`),
      }),
      h('p', { class: 'settings-note' }, 'Default labels go on every issue filed from the HUD; GitHub creates one that the repo does not have yet.'));
    paint();
    load();
    check();
  }

  HUD.on('state', /** @param {{llm?: string, llmReason?: string}} m - the hello state @returns {void} */ (m) => { filer = { status: m.llm || 'off', reason: m.llmReason || '' }; paint(); });
  HUD.on('llm.status', /** @param {{status?: string, reason?: string}} m - the filer model changed state @returns {void} */ (m) => { filer = { status: m.status || 'off', reason: m.reason || '' }; paint(); });

  HUD.widgets.register('todo', { title: 'Todo, notes & issues', status, render });

  return { check };
})();
