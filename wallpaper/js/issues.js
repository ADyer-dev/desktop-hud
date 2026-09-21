/*
 * "Issues" tab of the todo widget: file a github issue into one of my repos.
 *
 * the companion owns the token and the repo/label allowlists (companion/src/github.js);
 * this side only sends { repo, type, title, body } and shows the result. the form is
 * keyboard-first: type to filter repos, tab between fields, ctrl+l cycles the type,
 * ctrl+enter files. the draft is saved in the companion store, so a wallpaper reload or
 * a failed request never loses a write-up.
 */
HUD.issues = (function () {
  const { $, $$, h } = HUD;
  const MAX_RECENT = 6;
  const MAX_SHOWN = 50; // repo rows rendered at once; typing narrows the rest
  let repos = null;     // [{ repo, private }] once loaded
  let types = [];
  let state = { repo: '', type: '', title: '', body: '', recent: [] };
  let configured = true;
  let loading = false, sending = false;
  let hi = 0;           // highlighted row in the repo list
  let saveTimer = null;

  const els = () => ({ repo: $('#gh-repo'), list: $('#gh-repo-list'), title: $('#gh-title'), body: $('#gh-body') });
  const saveSoon = () => { clearTimeout(saveTimer); saveTimer = setTimeout(() => HUD.send({ t: 'store.set', key: 'github', value: state }), 400); };

  function status(text, kind) {
    const el = $('#gh-status');
    el.textContent = text || '';
    el.className = 'gh-status' + (kind ? ' ' + kind : '');
  }

  // ---------------------------------------------------------------- repos
  async function loadRepos(refresh) {
    if (loading || !configured || !HUD.isConnected()) return;
    loading = true;
    if (!repos) status('Loading repositories…');
    const r = await HUD.request({ t: 'gh.repos', refresh: !!refresh }, 15000);
    loading = false;
    if (!r || r.error) { status(r ? r.error : 'No reply from the companion.', 'error'); return; }
    repos = r.repos;
    types = r.types || [];
    if (state.type && !types.includes(state.type)) state.type = '';
    // a remembered repo that is no longer allowed would only fail on submit: drop it now
    if (state.repo && !repos.some((x) => x.repo === state.repo)) { state.repo = ''; $('#gh-repo').value = ''; }
    status('');
    renderTypes();
    renderList();
  }

  // rows matching the filter text; the text equal to the chosen repo counts as "no filter"
  function matches() {
    const q = $('#gh-repo').value.trim().toLowerCase();
    const all = repos || [];
    return (!q || q === state.repo.toLowerCase() ? all : all.filter((r) => r.repo.toLowerCase().includes(q))).slice(0, MAX_SHOWN);
  }

  function renderList() {
    const { list } = els();
    const rows = matches();
    hi = Math.max(0, Math.min(hi, rows.length - 1));
    list.textContent = '';
    rows.forEach((r, i) => {
      // mousedown, not click: the widget's own mousedown handler would otherwise close the list first
      list.append(h('li', { class: 'gh-repo-row no-drag' + (i === hi ? ' hi' : ''), onmousedown: (e) => { e.preventDefault(); e.stopPropagation(); pick(r.repo); } },
        h('span', { class: 'name' }, r.repo), r.private ? h('span', { class: 'tag' }, 'private') : null));
    });
    if (repos && !rows.length) list.append(h('li', { class: 'empty' }, 'No matching repository.'));
    const row = list.children[hi];
    if (row && row.scrollIntoView) row.scrollIntoView({ block: 'nearest' });
  }

  function openList(open) {
    $('#gh-repo-list').classList.toggle('hidden', !open);
    if (open) { renderList(); if (!repos) loadRepos(); }
    // closing with a half-typed filter restores the chosen repo so the field never lies
    else if ($('#gh-repo').value !== state.repo) $('#gh-repo').value = state.repo;
  }

  function pick(repo) {
    state.repo = repo;
    $('#gh-repo').value = repo;
    saveSoon();
    HUD.todo.edit($('#gh-title')); // closes the list via onEdit and moves on
  }

  // ---------------------------------------------------------------- type chips
  function renderTypes() {
    const box = $('#gh-types');
    box.textContent = '';
    for (const t of ['', ...types]) {
      box.append(h('button', { type: 'button', class: 'gh-type' + (state.type === t ? ' active' : ''), title: 'Ctrl+L cycles', onclick: () => setType(t) }, t || 'No label'));
    }
  }
  function setType(t) { state.type = t; saveSoon(); renderTypes(); }
  function cycleType() { const all = ['', ...types]; setType(all[(all.indexOf(state.type) + 1) % all.length]); }

  // ---------------------------------------------------------------- submit
  async function submit() {
    if (sending) return;
    const { title, body } = els();
    if (!state.repo) { status('Pick a repository first.', 'error'); HUD.todo.edit($('#gh-repo')); return; }
    if (!title.value.trim()) { status('A title is required.', 'error'); HUD.todo.edit(title); return; }
    sending = true;
    $('#gh-submit').disabled = true;
    status(`Filing in ${state.repo}…`);
    const r = await HUD.request({ t: 'gh.create', repo: state.repo, type: state.type, title: title.value, body: body.value }, 15000);
    sending = false;
    $('#gh-submit').disabled = false;
    // every failure path keeps the text in the form
    if (!r) { status('No reply — check the repo before retrying, it may have been filed.', 'error'); return; }
    if (r.error) { status(r.status === 401 ? 'GitHub rejected the token (expired?).' : r.error, 'error'); return; }
    state.recent = [{ ...r.issue, at: Date.now() }, ...(state.recent || [])].slice(0, MAX_RECENT);
    state.title = state.body = '';
    title.value = body.value = '';
    title.dispatchEvent(new Event('input', { bubbles: true })); // shrink the auto-grown title
    saveSoon();
    status(`Filed ${r.issue.repo}#${r.issue.number}`, 'ok');
    renderRecent();
    HUD.todo.edit(title); // ready for the next one in the same repo
  }

  function renderRecent() {
    const list = $('#gh-recent');
    list.textContent = '';
    for (const it of state.recent || []) {
      list.append(h('li', { class: 'gh-recent-row', title: 'Open in browser', onclick: () => HUD.send({ t: 'gh.open', url: it.url }) },
        h('span', { class: 'ref' }, `${String(it.repo).split('/').pop()}#${it.number}`), h('span', { class: 'name' }, it.title)));
    }
  }

  // ---------------------------------------------------------------- keys
  // shared by the relayed (wallpaper engine) and native (browser) paths. returns true when
  // the key was consumed; anything else falls through to normal text editing.
  function onKey(k, el) {
    if (k.ctrl && !k.alt && k.vk === 13) { submit(); return true; }       // ctrl+enter
    if (k.ctrl && !k.alt && !k.shift && k.vk === 76) { cycleType(); return true; } // ctrl+l
    if (k.ctrl && !k.alt && !k.shift && k.vk === 82) { loadRepos(true); return true; } // ctrl+r
    if (el && el.id === 'gh-repo' && !k.ctrl && !k.alt) {
      const rows = matches();
      if (k.vk === 38 || k.vk === 40) { hi = (hi + (k.vk === 38 ? -1 : 1) + rows.length) % Math.max(1, rows.length); renderList(); return true; }
      if (k.vk === 13) { if (rows[hi]) pick(rows[hi].repo); return true; }
    }
    // single-line title: enter moves on to the description instead of adding a newline
    if (el && el.id === 'gh-title' && k.vk === 13 && !k.ctrl) { HUD.todo.edit($('#gh-body')); return true; }
    return false;
  }

  // the field todo.js is now editing (or null): drives the repo list's visibility
  function onEdit(el) { openList(!!el && el.id === 'gh-repo'); if (el && el.id === 'gh-repo') el.select(); }

  // repos load lazily, the first time the tab is actually looked at: no github call at startup
  function onShow() {
    $('#gh-setup').classList.toggle('hidden', configured);
    $('#gh-form').classList.toggle('hidden', !configured);
    $('#gh-submit').disabled = !configured || sending;
    if (!repos && $('#gh-form').offsetParent) loadRepos();
  }

  // where the keyboard lands when the tab is entered: the title once a repo is remembered
  const defaultField = () => (configured ? $(state.repo ? '#gh-title' : '#gh-repo') : null);

  function applyState(s, withDraft) {
    state = { repo: '', type: '', title: '', body: '', recent: [], ...(s || {}) };
    if (withDraft) { const e = els(); e.repo.value = state.repo; e.title.value = state.title; e.body.value = state.body; }
    renderTypes();
    renderRecent();
  }

  function start() {
    const { repo, title, body } = els();
    repo.addEventListener('input', () => { hi = 0; renderList(); });
    title.addEventListener('input', () => { state.title = title.value; saveSoon(); });
    body.addEventListener('input', () => { state.body = body.value; saveSoon(); });
    $('#gh-submit').addEventListener('click', submit);

    HUD.on('state', (m) => {
      configured = m.githubConfigured !== false;
      // keep what is being typed if the companion merely reconnected
      const typing = title.value || body.value;
      applyState(typing ? { ...m.github, title: title.value, body: body.value } : m.github, !typing);
      onShow();
    });
    // another wallpaper instance filed something: only the shared list is taken, never its draft
    HUD.on('store', (m) => { if (m.key === 'github' && m.value) { state.recent = m.value.recent || []; renderRecent(); } });
    HUD.on('disconnected', () => { repos = null; });
    applyState(null, true);
  }

  return { start, onKey, onEdit, onShow, defaultField, fields: () => (configured ? $$('#gh-form .hud-input') : []) };
})();
