/*
 * "Issues" tab of the todo widget: file a github issue into one of my repos.
 *
 * the companion owns the token (companion/src/github.js); this side only sends
 * { repo, labels, title, body } and shows the result. repos are whatever the token can
 * reach and labels are the chosen repo's own, both fetched through the companion and
 * picked from filterable lists. the form is keyboard-first: type to filter, ↑↓ enter,
 * tab between fields, ctrl+l jumps to the labels, ctrl+enter files. the draft is saved in
 * the companion store, so a wallpaper reload or a failed request never loses a write-up.
 *
 * capture box (top of the form): one sentence, enter, and the companion's local model
 * (companion/src/llm.js) fills repo, labels, title and body in below for a glance and
 * ctrl+enter. the box only shows while the companion reports the model as available; the
 * form underneath is the same manual form either way.
 */
HUD.issues = (function () {
  const { $, $$, h } = HUD;
  const MAX_RECENT = 6;
  const MAX_SHOWN = 50;   // list rows rendered at once; typing narrows the rest
  let repos = null;       // [{ repo, private }] once loaded
  let labels = null;      // [{ name, color, description }] of labelsFor once loaded
  let labelsFor = '';     // the repo the label list belongs to
  let state = { repo: '', labels: [], title: '', body: '', note: '', recent: [] };
  let configured = true;
  let llm = { status: 'off', reason: '' }; // drafting model, as reported by the companion
  let loading = false, loadingLabels = false, sending = false, drafting = false;
  let hi = 0, hiLabel = 0; // highlighted rows in the repo / label lists
  let saveTimer = null;

  const els = () => ({ note: $('#gh-note'), repo: $('#gh-repo'), list: $('#gh-repo-list'), label: $('#gh-label'), labelList: $('#gh-label-list'), title: $('#gh-title'), body: $('#gh-body') });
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
    // a remembered repo the token no longer sees would only fail on submit: drop it now
    if (state.repo && !repos.some((x) => x.repo === state.repo)) { state.repo = ''; state.labels = []; $('#gh-repo').value = ''; saveSoon(); renderChips(); }
    // an empty list is almost always a token without repository access, not an empty account
    if (repos.length) status('');
    else status('The token cannot see any repository: give it access to your repos (Issues: read & write).', 'error');
    renderList();
    if (state.repo) loadLabels(refresh);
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
    // chosen labels carry over; loadLabels drops the ones this repo does not define
    loadLabels();
    HUD.todo.edit($('#gh-title')); // closes the list via onEdit and moves on
  }

  // ---------------------------------------------------------------- labels
  // the chosen repo's own labels, fetched once per repo (ctrl+r refreshes). chosen names that
  // the repo does not define (renamed, or kept from another repo) are dropped once it is known.
  async function loadLabels(refresh) {
    if (loadingLabels || !state.repo || !HUD.isConnected()) return;
    if (labelsFor === state.repo && labels && !refresh) return;
    const repo = state.repo;
    loadingLabels = true;
    const r = await HUD.request({ t: 'gh.labels', repo, refresh: !!refresh }, 15000);
    loadingLabels = false;
    if (repo !== state.repo) { loadLabels(refresh); return; } // another repo was picked meanwhile
    labelsFor = repo;
    if (!r || r.error) { labels = []; status(r ? r.error : 'No reply from the companion.', 'error'); }
    else {
      labels = r.labels;
      const names = new Set(labels.map((l) => l.name));
      const kept = state.labels.filter((n) => names.has(n));
      if (kept.length !== state.labels.length) { state.labels = kept; saveSoon(); }
    }
    renderChips();
    renderLabelList();
  }

  function labelMatches() {
    const q = $('#gh-label').value.trim().toLowerCase();
    const all = labels || [];
    return (q ? all.filter((l) => l.name.toLowerCase().includes(q)) : all).slice(0, MAX_SHOWN);
  }

  function renderLabelList() {
    const { labelList } = els();
    const rows = labelMatches();
    hiLabel = Math.max(0, Math.min(hiLabel, rows.length - 1));
    labelList.textContent = '';
    rows.forEach((l, i) => {
      const on = state.labels.includes(l.name);
      labelList.append(h('li', { class: 'gh-repo-row no-drag' + (i === hiLabel ? ' hi' : '') + (on ? ' on' : ''), title: l.description || '',
        onmousedown: (e) => { e.preventDefault(); e.stopPropagation(); toggleLabel(l.name); } },
        h('span', { class: 'gh-dot', style: `background:#${l.color}` }), h('span', { class: 'name' }, l.name), on ? h('span', { class: 'tag' }, '✓') : null));
    });
    if (!state.repo) labelList.append(h('li', { class: 'empty' }, 'Pick a repository first.'));
    else if (!labels || labelsFor !== state.repo) labelList.append(h('li', { class: 'empty' }, 'Loading labels…'));
    else if (!rows.length) labelList.append(h('li', { class: 'empty' }, labels.length ? 'No matching label.' : 'This repository has no labels.'));
    const row = labelList.children[hiLabel];
    if (row && row.scrollIntoView) row.scrollIntoView({ block: 'nearest' });
  }

  // chosen labels, shown as chips in front of the filter box; clicking one removes it
  function renderChips() {
    const box = $('#gh-chips');
    box.textContent = '';
    for (const name of state.labels) {
      const l = labelsFor === state.repo ? (labels || []).find((x) => x.name === name) : null;
      box.append(h('button', { type: 'button', class: 'gh-chip no-drag', title: 'Remove label',
        onmousedown: (e) => { e.preventDefault(); e.stopPropagation(); toggleLabel(name); } },
        h('span', { class: 'gh-dot', style: l ? `background:#${l.color}` : '' }), name));
    }
    $('#gh-label').placeholder = state.labels.length ? 'Add label…' : 'Labels — type to filter, ↑↓ Enter toggles';
  }

  function toggleLabel(name) {
    state.labels = state.labels.includes(name) ? state.labels.filter((n) => n !== name) : [...state.labels, name];
    saveSoon();
    renderChips();
    renderLabelList();
  }

  function openLabelList(open) {
    $('#gh-label-list').classList.toggle('hidden', !open);
    if (open) { renderLabelList(); loadLabels(); }
    else $('#gh-label').value = ''; // the filter only means something while the list is open
  }

  // ---------------------------------------------------------------- drafting
  // the capture box is only offered while the companion says the model can answer; "error"
  // and "off" both fall back to the plain form, with the reason shown once in the status line
  const llmAvailable = () => configured && (llm.status === 'ready' || llm.status === 'asleep' || llm.status === 'starting');

  function renderLlm() {
    const box = $('#gh-capture');
    const was = !box.classList.contains('hidden');
    box.classList.toggle('hidden', !llmAvailable());
    const { note } = els();
    note.placeholder = llm.status === 'starting' ? 'Drafting model is starting…' : 'Describe it in a sentence — Enter drafts, Ctrl+Enter files';
    if (was && !llmAvailable() && llm.status === 'error') status(`Drafting is off: ${llm.reason}`, 'error');
  }

  // enter in the capture box: the note goes to the companion, the model's draft lands in the
  // form (repo too, when routed), the note stays until the issue is filed
  async function draft() {
    if (drafting || sending) return;
    const { note, title, body } = els();
    const text = note.value.trim();
    if (!text) { status('Type a sentence first.', 'error'); return; }
    if (!llmAvailable()) { status('The drafting model is off — fill in the form below.', 'error'); return; }
    drafting = true;
    $('#gh-capture').classList.add('busy');
    status(llm.status === 'ready' ? 'Drafting…' : 'Waking the drafting model…', 'busy');
    const r = await HUD.request({ t: 'llm.draft', repo: state.repo, note: text }, 45000);
    drafting = false;
    $('#gh-capture').classList.remove('busy');
    if (!r) { status('No reply from the companion.', 'error'); return; }
    if (r.error) { status(r.error, 'error'); return; }
    const d = r.draft;
    if (d.repo && d.repo !== state.repo) { state.repo = d.repo; $('#gh-repo').value = d.repo; labels = null; labelsFor = ''; }
    // the companion already limited the labels to the repo's own list; loadLabels keeps them
    state.labels = d.labels || [];
    state.title = title.value = d.title || '';
    state.body = body.value = d.body || '';
    title.dispatchEvent(new Event('input', { bubbles: true })); // autogrow to the new title
    saveSoon();
    renderChips();
    loadLabels();
    renderLabelList();
    status(`Drafted as ${d.kind} (${d.priority}) — check it, Ctrl+Enter files`, 'ok');
  }

  // ---------------------------------------------------------------- submit
  async function submit() {
    if (sending || drafting) return;
    const { note, title, body } = els();
    if (!state.repo) { status('Pick a repository first.', 'error'); HUD.todo.edit($('#gh-repo')); return; }
    if (!title.value.trim()) { status('A title is required.', 'error'); HUD.todo.edit(title); return; }
    sending = true;
    $('#gh-submit').disabled = true;
    status(`Filing in ${state.repo}…`);
    const r = await HUD.request({ t: 'gh.create', repo: state.repo, labels: state.labels, title: title.value, body: body.value }, 15000);
    sending = false;
    $('#gh-submit').disabled = false;
    // every failure path keeps the text in the form
    if (!r) { status('No reply — check the repo before retrying, it may have been filed.', 'error'); return; }
    if (r.error) { status(r.status === 401 ? 'GitHub rejected the token (expired?).' : r.error, 'error'); return; }
    state.recent = [{ ...r.issue, at: Date.now() }, ...(state.recent || [])].slice(0, MAX_RECENT);
    state.title = state.body = state.note = '';
    state.labels = []; // labels are per issue; the repo is kept for the next one
    title.value = body.value = note.value = '';
    title.dispatchEvent(new Event('input', { bubbles: true })); // shrink the auto-grown fields
    note.dispatchEvent(new Event('input', { bubbles: true }));
    saveSoon();
    status(`Filed ${r.issue.repo}#${r.issue.number}`, 'ok');
    renderChips();
    renderRecent();
    HUD.todo.edit(defaultField()); // ready for the next one in the same repo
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
    if (k.ctrl && !k.alt && !k.shift && k.vk === 76) { HUD.todo.edit($('#gh-label')); return true; } // ctrl+l
    if (k.ctrl && !k.alt && !k.shift && k.vk === 82) { loadRepos(true); return true; } // ctrl+r
    // capture box: enter drafts (shift+enter still adds a line for a longer note)
    if (el && el.id === 'gh-note' && k.vk === 13 && !k.ctrl && !k.shift && !k.alt) { draft(); return true; }
    if (el && el.id === 'gh-repo' && !k.ctrl && !k.alt) {
      const rows = matches();
      if (k.vk === 38 || k.vk === 40) { hi = (hi + (k.vk === 38 ? -1 : 1) + rows.length) % Math.max(1, rows.length); renderList(); return true; }
      if (k.vk === 13) { if (rows[hi]) pick(rows[hi].repo); return true; }
    }
    if (el && el.id === 'gh-label' && !k.ctrl && !k.alt) {
      const rows = labelMatches();
      if (k.vk === 38 || k.vk === 40) { hiLabel = (hiLabel + (k.vk === 38 ? -1 : 1) + rows.length) % Math.max(1, rows.length); renderLabelList(); return true; }
      // enter toggles the highlighted label and clears the filter; the list stays open for more
      if (k.vk === 13) { if (rows[hiLabel]) { toggleLabel(rows[hiLabel].name); el.value = ''; renderLabelList(); } return true; }
      // backspace on an empty filter removes the last chosen label
      if (k.vk === 8 && !el.value && state.labels.length) { toggleLabel(state.labels[state.labels.length - 1]); return true; }
    }
    // single-line title: enter moves on to the description instead of adding a newline
    if (el && el.id === 'gh-title' && k.vk === 13 && !k.ctrl) { HUD.todo.edit($('#gh-body')); return true; }
    return false;
  }

  // the field todo.js is now editing (or null): drives the pickers' visibility
  function onEdit(el) {
    openList(!!el && el.id === 'gh-repo');
    openLabelList(!!el && el.id === 'gh-label');
    if (el && el.id === 'gh-repo') el.select();
  }

  // repos load lazily, the first time the tab is actually looked at: no github call at startup
  function onShow() {
    $('#gh-setup').classList.toggle('hidden', configured);
    $('#gh-form').classList.toggle('hidden', !configured);
    $('#gh-submit').disabled = !configured || sending;
    renderLlm();
    if (!repos && $('#gh-form').offsetParent) loadRepos();
  }

  // where the keyboard lands when the tab is entered: the capture box when the model is there,
  // else the title once a repo is remembered
  const defaultField = () => (!configured ? null : llmAvailable() ? $('#gh-note') : $(state.repo ? '#gh-title' : '#gh-repo'));

  function applyState(s, withDraft) {
    state = { repo: '', labels: [], title: '', body: '', note: '', recent: [], ...(s || {}) };
    if (!Array.isArray(state.labels)) state.labels = [];
    if (typeof state.note !== 'string') state.note = '';
    delete state.type; // pre-label-picker drafts carried a type chip
    if (withDraft) { const e = els(); e.repo.value = state.repo; e.title.value = state.title; e.body.value = state.body; e.note.value = state.note; }
    renderChips();
    renderRecent();
  }

  function start() {
    const { note, repo, label, title, body } = els();
    repo.addEventListener('input', () => { hi = 0; renderList(); });
    label.addEventListener('input', () => { hiLabel = 0; renderLabelList(); });
    title.addEventListener('input', () => { state.title = title.value; saveSoon(); });
    body.addEventListener('input', () => { state.body = body.value; saveSoon(); });
    note.addEventListener('input', () => { state.note = note.value; saveSoon(); });
    $('#gh-submit').addEventListener('click', submit);

    HUD.on('state', (m) => {
      configured = m.githubConfigured !== false;
      llm = { status: m.llm || 'off', reason: m.llmReason || '' };
      // keep what is being typed if the companion merely reconnected
      const typing = title.value || body.value || note.value;
      applyState(typing ? { ...m.github, title: title.value, body: body.value, note: note.value } : m.github, !typing);
      onShow();
    });
    HUD.on('llm.status', (m) => { llm = { status: m.status || 'off', reason: m.reason || '' }; renderLlm(); });
    // another wallpaper instance filed something: only the shared list is taken, never its draft
    HUD.on('store', (m) => { if (m.key === 'github' && m.value) { state.recent = m.value.recent || []; renderRecent(); } });
    HUD.on('disconnected', () => { repos = null; labels = null; labelsFor = ''; });
    applyState(null, true);
  }

  // editable fields of the tab, in tab-key order; the capture box only counts while shown
  const fields = () => (configured ? $$('#gh-form .hud-input').filter((el) => el.id !== 'gh-note' || llmAvailable()) : []);

  return { start, onKey, onEdit, onShow, defaultField, fields };
})();
