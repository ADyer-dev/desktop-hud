/*
 * "Issues" tab of the todo widget: file a github issue into one of my repos.
 *
 * the companion owns the token (companion/src/github.js); this side only sends
 * { repo, labels, title, body } and shows the result. repos are whatever the token can
 * reach and labels are the chosen repo's own, both fetched through the companion and
 * picked from filterable lists. the draft is saved in the companion store, so a wallpaper
 * reload or a failed request never loses a write-up.
 *
 * the tab is a capture box and a card (issue #6). one sentence, enter, and the companion's
 * local model (companion/src/llm.js) drafts repo, labels, title and body, shown as a
 * read-only card for a glance and ctrl+enter. the form fields (repo, labels, title, body)
 * only appear on demand: ctrl+e, the card's edit button, or a click on the card open the
 * same draft as fields; done (ctrl+e again) shows the card. while the companion reports the
 * model as unavailable the capture box is hidden and the fields are the tab, as before:
 * with no model they are the only way to write an issue.
 *
 * keyboard-first throughout: type to filter, ↑↓ enter, tab between fields, ctrl+l jumps to
 * the labels, ctrl+e toggles the fields, ctrl+enter files from anywhere in the tab.
 *
 * under the card, "recently filed" lists the newest three issues filed from here that are
 * still open: the companion is asked for their state (gh.states) and closed ones drop off,
 * so what has been dealt with is off the radar unless looked up on github itself.
 */
HUD.issues = (function () {
  const { $, $$, h } = HUD;
  const MAX_RECENT = 3;   // recently filed cards shown: the newest still open
  // recently filed issues remembered in the store. more than are shown, so when one of the
  // three on screen gets closed the next older open one takes its place instead of a gap
  const MAX_KEPT = 10;
  const PRUNE_MS = 5 * 60000;   // how often the shown list is checked against github
  const PRUNE_MIN_GAP_MS = 60000; // a check the tab being looked at again may trigger, at most
  const MAX_SHOWN = 50;   // list rows rendered at once; typing narrows the rest
  const MAX_FIT = 0.7;    // the auto-sized widget stops at this share of the screen and scrolls
  let repos = null;       // [{ repo, private }] once loaded
  let labels = null;      // [{ name, color, description }] of labelsFor once loaded
  let labelsFor = '';     // the repo the label list belongs to
  // kind and priority are what the model classified the draft as; empty for a typed draft.
  // repoPicked: the user chose the repo in the picker for this note. a repo routed by the model
  // or kept from the last filed issue is only a default, and a note naming another repo wins
  // over it when drafting (issue #39)
  let state = { repo: '', repoPicked: false, labels: [], title: '', body: '', note: '', kind: '', priority: '', recent: [] };
  let configured = true;
  let voiceChord = '';    // push-to-talk chord from config.json voice.chord; '' while voice notes are off
  let llm = { status: 'off', reason: '' }; // drafting model, as reported by the companion
  let loading = false, loadingLabels = false, sending = false, drafting = false, enriching = false;
  let editOpen = false;   // fields shown instead of the card (only meaningful with the model on)
  let hi = 0, hiLabel = 0; // highlighted rows in the repo / label lists
  let saveTimer = null;
  let statusTimer = null;  // clears a transient status line (the "filed" notice)
  const FILED_NOTICE_MS = 5000; // the filed issue stays listed under recently filed anyway

  const els = () => ({ note: $('#gh-note'), repo: $('#gh-repo'), list: $('#gh-repo-list'), label: $('#gh-label'), labelList: $('#gh-label-list'), title: $('#gh-title'), body: $('#gh-body') });
  const saveSoon = () => { clearTimeout(saveTimer); saveTimer = setTimeout(() => HUD.send({ t: 'store.set', key: 'github', value: state }), 400); };

  // ttl (ms) makes the line transient: it clears itself unless a newer status replaced it.
  // any call cancels a pending clear, so an error shown meanwhile is never wiped early
  function status(text, kind, ttl) {
    clearTimeout(statusTimer);
    statusTimer = ttl ? setTimeout(() => status(''), ttl) : null;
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
    if (state.repo && !repos.some((x) => x.repo === state.repo)) { state.repo = ''; state.labels = []; $('#gh-repo').value = ''; saveSoon(); renderChips(); renderCard(); }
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
    state.repoPicked = true;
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
    renderCard(); // the card's chips take their colours from this list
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

  // the colour github shows for a chosen label, once the repo's list is here; none until then
  function labelColor(name) {
    const l = labelsFor === state.repo ? (labels || []).find((x) => x.name === name) : null;
    return l ? `background:#${l.color}` : '';
  }

  // chosen labels, shown as chips in front of the filter box; clicking one removes it
  function renderChips() {
    const box = $('#gh-chips');
    box.textContent = '';
    for (const name of state.labels) {
      box.append(h('button', { type: 'button', class: 'gh-chip no-drag', title: 'Remove label',
        onmousedown: (e) => { e.preventDefault(); e.stopPropagation(); toggleLabel(name); } },
        h('span', { class: 'gh-dot', style: labelColor(name) }), name));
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

  // ---------------------------------------------------------------- card
  // the draft as a read-only card, or the same draft as fields. the fields are the tab while
  // the model is off (nothing else could write a draft) and otherwise only while editOpen.
  const showFields = () => configured && (editOpen || !llmAvailable());
  const hasDraft = () => !!(state.title || state.body || state.labels.length);
  const shortRepo = (repo) => String(repo || '').split('/').pop();
  /**
   * The issue's own reference: github issues have a number, local (git-bug) issues a hex id.
   *
   * @param {{number?: number, id?: string}} it - a filed issue
   * @returns {string} "#12" or "#92fc429"
   */
  const issueRef = (it) => `#${it.number ?? it.id}`;
  /**
   * What the companion needs to find a filed issue again: { repo, number } or { repo, id }.
   *
   * @param {{repo: string, number?: number, id?: string}} it - a filed issue
   * @returns {{repo: string, number?: number, id?: string}} the lookup pair
   */
  const issueLookup = (it) => (typeof it.id === 'string' && it.number == null ? { repo: it.repo, id: it.id } : { repo: it.repo, number: it.number });

  function renderCard() {
    const card = $('#gh-card');
    $('#gh-fields').classList.toggle('hidden', !showFields());
    // "done" only makes sense when there is a card to go back to
    $('#gh-done').classList.toggle('hidden', !llmAvailable());
    card.classList.toggle('hidden', showFields() || !hasDraft());
    card.classList.toggle('busy', enriching);
    if (card.classList.contains('hidden')) return;
    card.textContent = '';
    // a press anywhere on the card opens the fields at the part pressed. mousedown, not
    // click: the widget's mousedown handler would otherwise drop the editing field first
    const open = (id) => (e) => { e.preventDefault(); e.stopPropagation(); setEdit(true, $(id)); };
    card.append(
      h('div', { class: 'gh-card-head' },
        h('span', { class: 'repo no-drag', title: state.repo || 'No repository', onmousedown: open('#gh-repo') }, state.repo ? shortRepo(state.repo) : 'no repository'),
        state.kind ? h('span', { class: 'gh-badge', 'data-kind': state.kind }, state.kind) : null,
        state.priority ? h('span', { class: 'gh-badge', 'data-priority': state.priority }, state.priority) : null,
        h('span', { class: 'spacer' }),
        h('button', { type: 'button', class: 'gh-card-btn no-drag', title: 'Edit the draft (Ctrl+E)', onmousedown: open('#gh-title') }, 'Edit')),
      h('div', { class: 'gh-card-title no-drag' + (state.title ? '' : ' faint'), onmousedown: open('#gh-title') }, state.title || 'Untitled — a title is required'),
      state.labels.length ? h('div', { class: 'gh-card-labels no-drag', onmousedown: open('#gh-label') },
        state.labels.map((name) => h('span', { class: 'gh-chip' }, h('span', { class: 'gh-dot', style: labelColor(name) }), name))) : null,
      state.body ? h('div', { class: 'gh-card-body no-drag', onmousedown: open('#gh-body') }, md(state.body)) : null,
      h('div', { class: 'gh-card-foot' }, enriching ? 'Exploring the code — the card grows when it is done' : 'Ctrl+Enter files · Ctrl+E edits'));
  }

  // open = fields instead of the card (field = the one to land in), false = back to the card.
  // a toggle from the keyboard lands where it makes sense: the title, or the repo when none
  function setEdit(open, field) {
    editOpen = !!open;
    renderCard();
    HUD.todo.edit(open ? field || $(state.repo ? '#gh-title' : '#gh-repo') : defaultField());
  }

  // the body is markdown, from the model or typed. render the little the drafts use —
  // headings, bullet and numbered lists, fenced code, paragraphs, **bold**, `code` — as
  // elements built one by one, never as html: nothing the model writes can become markup
  function md(text) {
    const frag = document.createDocumentFragment();
    let list = null, para = [], fence = null;
    const endPara = () => { if (para.length) { frag.append(h('p', {}, inline(para.join(' ')))); para = []; } };
    for (const raw of String(text).replace(/\r/g, '').split('\n')) {
      const line = raw.trimEnd();
      if (fence) { if (/^\s*```/.test(line)) { frag.append(h('pre', {}, fence.join('\n'))); fence = null; } else fence.push(raw); continue; }
      if (/^\s*```/.test(line)) { endPara(); list = null; fence = []; continue; }
      if (!line.trim()) { endPara(); list = null; continue; }
      // "## heading", or a line that is only a bold phrase, the way the drafts mark their
      // sections ("**what happens**", "**likely cause** (medium confidence)")
      const hd = /^#{1,6}\s+(.*)/.exec(line) || /^(\*\*[^*\n]+\*\*(?:\s*\([^)\n]*\))?:?)$/.exec(line.trim());
      if (hd) { endPara(); list = null; frag.append(h('div', { class: 'h' }, inline(hd[1]))); continue; }
      const li = /^\s*(?:[-*+]|\d+[.)])\s+(.*)/.exec(line);
      if (li) {
        endPara();
        const tag = /^\s*\d/.test(line) ? 'ol' : 'ul';
        if (!list || list.tagName.toLowerCase() !== tag) { list = h(tag, {}); frag.append(list); }
        list.append(h('li', {}, inline(li[1])));
        continue;
      }
      // an indented line right under a bullet continues it
      if (list && /^\s{2,}/.test(raw)) { list.lastChild.append(' ', ...inline(line.trim())); continue; }
      list = null;
      para.push(line.trim());
    }
    endPara();
    if (fence) frag.append(h('pre', {}, fence.join('\n'))); // unterminated fence: show what is there
    return frag;
  }

  // `code` and **bold**; everything else stays text
  function inline(s) {
    const out = [];
    const re = /`[^`\n]+`|\*\*[^*\n]+\*\*/g;
    let last = 0, m;
    while ((m = re.exec(s))) {
      if (m.index > last) out.push(s.slice(last, m.index));
      out.push(m[0][0] === '`' ? h('code', {}, m[0].slice(1, -1)) : h('strong', {}, m[0].slice(2, -2)));
      last = m.index + m[0].length;
    }
    if (last < s.length) out.push(s.slice(last));
    return out;
  }

  // ---------------------------------------------------------------- drafting
  // the capture box is only offered while the companion says the model can answer; "error"
  // and "off" both fall back to the plain fields, with the reason shown once in the status line
  const llmAvailable = () => configured && (llm.status === 'ready' || llm.status === 'asleep' || llm.status === 'starting');

  function renderLlm() {
    const box = $('#gh-capture');
    const was = !box.classList.contains('hidden');
    box.classList.toggle('hidden', !llmAvailable());
    const { note } = els();
    note.placeholder = llm.status === 'starting' ? 'Drafting model is starting…' : 'Describe it in a sentence — Enter drafts, Ctrl+Enter files';
    if (was && !llmAvailable() && llm.status === 'error') status(`Drafting is off: ${llm.reason}`, 'error');
    renderCard(); // the fields stand in for the card while the model is away
  }

  // enter in the capture box: the note goes to the companion, the model's draft lands in the
  // state (repo too, when routed) and the card, the note stays until the issue is filed
  async function draft() {
    if (drafting || sending) return;
    const { note, title, body } = els();
    const text = note.value.trim();
    if (!text) { status('Type a sentence first.', 'error'); return; }
    if (!llmAvailable()) { status('The drafting model is off — fill in the fields below.', 'error'); return; }
    drafting = true;
    enrichSeq++; enriching = false; // a running exploration belongs to the previous draft
    $('#gh-capture').classList.add('busy');
    status(llm.status === 'ready' ? 'Drafting…' : 'Waking the drafting model…', 'busy');
    const r = await HUD.request({ t: 'llm.draft', repo: state.repo, picked: !!state.repoPicked, note: text }, 45000);
    drafting = false;
    $('#gh-capture').classList.remove('busy');
    if (!r) { status('No reply from the companion.', 'error'); return; }
    if (r.error) { status(r.error, 'error'); return; }
    const d = r.draft;
    // a repo the companion chose (routed, or named by the note) is still only a default
    if (d.repo && d.repo !== state.repo) { state.repo = d.repo; state.repoPicked = false; $('#gh-repo').value = d.repo; labels = null; labelsFor = ''; }
    // the companion already limited the labels to the repo's own list; loadLabels keeps them
    state.labels = d.labels || [];
    state.title = title.value = d.title || '';
    state.body = body.value = d.body || '';
    state.kind = d.kind || '';
    state.priority = d.priority || '';
    title.dispatchEvent(new Event('input', { bubbles: true })); // autogrow to the new title
    saveSoon();
    renderChips();
    loadLabels();
    renderLabelList();
    editOpen = false; // a fresh draft is shown as the card, even if the old one was being edited
    enriching = !!d.enrichable;
    renderCard();
    status(`Drafted as ${d.kind} (${d.priority}) — check it, Ctrl+Enter files`, 'ok');
    if (d.enrichable) enrich(text, d);
  }

  // second stage, started right after a draft when the companion has a local checkout of the
  // repo: the model explores the code and the body grows "where to look / likely cause /
  // suggested approach". the tab stays usable: ctrl+enter files whatever is there right now,
  // and a result that arrives after the draft moved on (filed, redrafted, repo changed) is
  // dropped. edits made to the body meanwhile are kept: the new sections are appended to them
  let enrichSeq = 0; // bumped whenever a result would no longer belong to what is on screen
  async function enrich(note, d) {
    const seq = ++enrichSeq;
    const repo = state.repo;
    const draftBody = d.body || '';
    const draft = { kind: d.kind, title: d.title, body: draftBody };
    status(`Exploring ${shortRepo(repo)} for context…`, 'busy');
    const r = await HUD.request({ t: 'llm.enrich', repo, note, draft }, 180000);
    if (seq !== enrichSeq || state.repo !== repo) return;
    enriching = false;
    if (!r) { renderCard(); status('Exploring the code took too long — the short draft stands, Ctrl+Enter files', 'error'); return; }
    if (r.error) { renderCard(); status(`Could not explore the code: ${r.error} — the short draft stands`, 'error'); return; }
    const { body } = els();
    const extra = r.body.startsWith(draftBody) ? r.body.slice(draftBody.length) : '\n\n' + r.body;
    body.value = body.value === draftBody ? r.body : body.value.replace(/\s+$/, '') + extra;
    state.body = body.value;
    body.dispatchEvent(new Event('input', { bubbles: true }));
    saveSoon();
    renderCard();
    const n = (r.where || []).length;
    status(`Explored the code in ${r.toolCalls} tool calls — ${n ? `${n} place${n === 1 ? '' : 's'} to look, ${r.confidence} confidence` : 'nothing definite found'}. Ctrl+Enter files`, n ? 'ok' : '');
  }

  // ---------------------------------------------------------------- submit
  async function submit() {
    if (sending || drafting) return;
    const { note, title, body } = els();
    if (!state.repo) { status('Pick a repository first.', 'error'); setEdit(true, $('#gh-repo')); return; }
    if (!title.value.trim()) { status('A title is required.', 'error'); setEdit(true, title); return; }
    sending = true;
    $('#gh-submit').disabled = true;
    status(`Filing in ${state.repo}…`);
    const r = await HUD.request({ t: 'gh.create', repo: state.repo, labels: state.labels, title: title.value, body: body.value }, 15000);
    sending = false;
    $('#gh-submit').disabled = false;
    // every failure path keeps the draft
    if (!r) { status('No reply — check the repo before retrying, it may have been filed.', 'error'); return; }
    if (r.error) { status(r.status === 401 ? 'GitHub rejected the token (expired?).' : r.error, 'error'); return; }
    state.recent = [{ ...r.issue, labels: state.labels, at: Date.now() }, ...(state.recent || [])].slice(0, MAX_KEPT);
    enrichSeq++; enriching = false; // filed: an exploration still running has nothing to land in
    state.title = state.body = state.note = state.kind = state.priority = '';
    state.labels = []; // labels are per issue; the repo is kept for the next one,
    state.repoPicked = false; // but only as a default a note naming another repo overrides
    title.value = body.value = note.value = '';
    title.dispatchEvent(new Event('input', { bubbles: true })); // shrink the auto-grown fields
    note.dispatchEvent(new Event('input', { bubbles: true }));
    saveSoon();
    status(`Filed ${r.issue.repo}${issueRef(r.issue)}`, 'ok', FILED_NOTICE_MS);
    renderChips();
    editOpen = false;
    renderCard();
    renderRecent();
    HUD.todo.edit(defaultField()); // ready for the next one in the same repo
  }

  // "2m", "3h", "5d": enough to tell this session's issues from last week's
  function ago(at) {
    const s = Math.max(0, (Date.now() - at) / 1000);
    if (s < 60) return 'now';
    if (s < 3600) return `${Math.floor(s / 60)}m`;
    if (s < 86400) return `${Math.floor(s / 3600)}h`;
    return `${Math.floor(s / 86400)}d`;
  }

  // the newest few filed issues that are still open, as compact cards; clicking one opens it
  // in the browser. only the shown ones matter here: the store keeps up to MAX_KEPT
  function renderRecent() {
    const list = $('#gh-recent');
    list.textContent = '';
    for (const it of (state.recent || []).slice(0, MAX_RECENT)) {
      // github cards open their page in the browser; local ones open git-bug in their repo
      const openMsg = it.url ? { t: 'gh.open', url: it.url } : { t: 'gh.open', ...issueLookup(it) };
      list.append(h('li', { class: 'gh-recent-card no-drag', title: it.url ? 'Open in browser' : 'Open with git-bug', onclick: () => HUD.send(openMsg) },
        h('span', { class: 'ref' }, `${shortRepo(it.repo)}${issueRef(it)}`),
        h('span', { class: 'name' }, it.title),
        (it.labels || []).length ? h('span', { class: 'labels' }, it.labels.map((name) => h('span', { class: 'gh-chip' }, name))) : null,
        it.at ? h('span', { class: 'when' }, ago(it.at)) : null));
    }
  }

  // an issue that was dealt with on github leaves the list: what has been addressed should
  // not stay on the radar. the companion looks up every remembered issue (gh.states) and the
  // closed or gone ones are dropped from the store, so every wallpaper instance loses them.
  // anything the lookup could not settle (offline, expired token, repo no longer allowed) is
  // left alone; a stale card beats a vanished one. run at connect, when the tab is looked at
  // (at most once a minute) and on a timer while the list is on screen. `force` skips the gap
  let pruning = false, prunedAt = 0;
  const issueKey = (it) => `${it.repo}${issueRef(it)}`;
  async function pruneResolved(force) {
    if (pruning || !HUD.isConnected() || !configured || !(state.recent || []).length) return;
    if (!force && Date.now() - prunedAt < PRUNE_MIN_GAP_MS) return;
    pruning = true;
    prunedAt = Date.now();
    try {
      const issues = state.recent.map(issueLookup);
      const r = await HUD.request({ t: 'gh.states', issues }, 15000);
      if (!r || r.error || !Array.isArray(r.states)) return; // the widget shows no error: nothing was asked for
      const done = new Set(r.states.filter((s) => s.state !== 'open').map(issueKey));
      if (!done.size) return;
      // filter the list as it is now, not as it was sent: an issue filed meanwhile stays
      const kept = (state.recent || []).filter((it) => !done.has(issueKey(it)));
      if (kept.length === (state.recent || []).length) return;
      state.recent = kept;
      saveSoon();
      renderRecent();
    } finally {
      pruning = false;
    }
  }

  // ---------------------------------------------------------------- auto size
  // the todo widget takes the issues tab's content height: small with just the capture box,
  // as tall as the card once a draft is there, small again once it is filed. the other tabs
  // keep the saved height (windows.js autoHeight never overwrites it). measured by letting the
  // window size itself (height:auto) for one synchronous layout, so no frame is painted at it
  let fitQueued = false;
  function fitSoon() {
    if (fitQueued) return;
    fitQueued = true;
    requestAnimationFrame(() => { fitQueued = false; fit(); });
  }

  function fit() {
    const win = $('#w-todo');
    const tab = $('#gh-form').closest('.tab-body');
    // another tab (or a hidden widget): back to the saved height
    if (tab.classList.contains('hidden') || !win.offsetParent) { HUD.windows.autoHeight('todo', null); return; }
    const st = tab.scrollTop, was = win.style.height;
    win.style.height = 'auto';
    let want = win.offsetHeight;
    // an open repo/label list is absolutely positioned, so it adds nothing to the height: make
    // room for it, or the tab would clip it
    const top = win.getBoundingClientRect().top;
    const pad = parseFloat(getComputedStyle(tab).paddingBottom) || 0;
    for (const l of $$('#w-todo .gh-repo-list:not(.hidden)')) want = Math.max(want, l.getBoundingClientRect().bottom - top + pad + 2);
    win.style.height = was;
    tab.scrollTop = st; // the auto height briefly left nothing to scroll
    // windows.js still applies the widget's min height, keeps it on screen and stops it at the widget below
    HUD.windows.autoHeight('todo', Math.min(Math.ceil(want), Math.round(innerHeight * MAX_FIT)));
  }

  // ---------------------------------------------------------------- keys
  // shared by the relayed (wallpaper engine) and native (browser) paths. returns true when
  // the key was consumed; anything else falls through to normal text editing.
  function onKey(k, el) {
    if (k.ctrl && !k.alt && k.vk === 13) { submit(); return true; }       // ctrl+enter
    if (k.ctrl && !k.alt && !k.shift && k.vk === 76) { setEdit(true, $('#gh-label')); return true; } // ctrl+l
    if (k.ctrl && !k.alt && !k.shift && k.vk === 82) { loadRepos(true); return true; } // ctrl+r
    // ctrl+e: fields <-> card. with the model off the fields are all there is, nothing to toggle
    if (k.ctrl && !k.alt && !k.shift && k.vk === 69) { if (llmAvailable()) setEdit(!editOpen); return true; }
    // pgup/pgdn page the tab (card, fields and recently filed). relayed keys never reach the
    // browser's own scrolling, and on the native path a focused field would only move its caret
    if ((k.vk === 33 || k.vk === 34) && !k.ctrl && !k.alt && !k.shift) { page(k.vk === 33 ? -1 : 1); return true; }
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

  // one screen of the tab's scroll box, less a line so the reader keeps their place
  function page(dir) {
    const box = $('#gh-form').closest('.tab-body');
    const line = parseFloat(getComputedStyle(box).fontSize) * 1.5 || 20;
    box.scrollTop += dir * Math.max(line, box.clientHeight - line);
  }

  // the field todo.js is now editing (or null): drives the pickers' visibility
  function onEdit(el) {
    openList(!!el && el.id === 'gh-repo');
    openLabelList(!!el && el.id === 'gh-label');
    if (el && el.id === 'gh-repo') el.select();
  }

  /**
   * Writes a config chord the way a key cap reads: 'ctrl+alt+v' becomes 'Ctrl+Alt+V'.
   *
   * @param {string} chord - config.json voice.chord
   * @returns {string} the label
   * @example
   * chordLabel('ctrl+shift+f13'); // 'Ctrl+Shift+F13'
   */
  function chordLabel(chord) {
    const NAMES = { ctrl: 'Ctrl', control: 'Ctrl', alt: 'Alt', shift: 'Shift', space: 'Space', pause: 'Pause', scrolllock: 'Scroll Lock' };
    return chord.split('+').map((p) => p.trim().toLowerCase()).filter(Boolean)
      .map((p) => NAMES[p] || (p.length <= 3 ? p.toUpperCase() : p[0].toUpperCase() + p.slice(1))).join('+');
  }

  /**
   * Names the voice-note key under the capture box (issue #17); hidden while voice notes are off.
   *
   * @returns {void}
   */
  function renderVoiceHint() {
    const el = $('#gh-voice-hint');
    el.classList.toggle('hidden', !configured || !voiceChord);
    el.textContent = voiceChord ? `Voice note: hold ${chordLabel(voiceChord)} and speak, release to transcribe.` : '';
  }

  /**
   * Shows the tab: setup help or the form. Repos load lazily, the first time the tab is
   * actually looked at: no github call at startup.
   *
   * @returns {void}
   */
  function onShow() {
    renderVoiceHint();
    $('#gh-setup').classList.toggle('hidden', configured);
    $('#gh-form').classList.toggle('hidden', !configured);
    $('#gh-submit').disabled = !configured || sending;
    renderLlm();
    if (!repos && $('#gh-form').offsetParent) loadRepos();
    // the recently filed list is looked at again: drop what got closed since
    if ($('#gh-recent').offsetParent) pruneResolved(false);
  }

  // where the keyboard lands when the tab is entered: the capture box when the model is
  // there, else (or while editing) the title once a repo is remembered
  const defaultField = () => (!configured ? null : showFields() ? $(state.repo ? '#gh-title' : '#gh-repo') : $('#gh-note'));

  function applyState(s, withDraft) {
    state = { repo: '', repoPicked: false, labels: [], title: '', body: '', note: '', kind: '', priority: '', recent: [], ...(s || {}) };
    if (!Array.isArray(state.labels)) state.labels = [];
    for (const k of ['note', 'kind', 'priority']) if (typeof state[k] !== 'string') state[k] = '';
    delete state.type; // pre-label-picker drafts carried a type chip
    if (withDraft) { const e = els(); e.repo.value = state.repo; e.title.value = state.title; e.body.value = state.body; e.note.value = state.note; }
    renderChips();
    renderCard();
    renderRecent();
  }

  // ---------------------------------------------------------------- voice notes
  // push-to-talk (issue #5): the companion sends the take's phases and then the transcript as
  // plain text; it is appended to the capture box (the body field while the model is away),
  // and enter → draft → ctrl+enter applies as if it had been typed. the tab comes up on the
  // press so the status line is visible; keyboard focus moves only if no other widget has it
  function onVoice(m) {
    if (!$('#gh-form').offsetParent) $('#w-todo .bar-tab[data-tab="issues"]')?.click();
    if (m.phase === 'recording') { status('Listening… release the chord to transcribe', 'busy'); return; }
    if (m.phase === 'transcribing') { status('Transcribing…', 'busy'); return; }
    if (m.phase === 'error') { status(`Voice note: ${m.message || 'failed'}`, 'error'); return; }
    if (m.phase !== 'text' || !m.text) return;
    const el = llmAvailable() ? els().note : els().body;
    el.value = el.value.trim() ? `${el.value.replace(/\s+$/, '')} ${m.text}` : m.text;
    el.dispatchEvent(new Event('input', { bubbles: true })); // saves the draft and autogrows
    el.selectionStart = el.selectionEnd = el.value.length;
    const owner = HUD.input.active();
    if (!owner || owner.el.contains(el)) HUD.todo.edit(el);
    status(el === els().note ? 'Voice note added — Enter drafts, Ctrl+Enter files' : 'Voice note added to the body', 'ok');
  }

  function start() {
    const { note, repo, label, title, body } = els();
    repo.addEventListener('input', () => { hi = 0; renderList(); });
    label.addEventListener('input', () => { hiLabel = 0; renderLabelList(); });
    // a retyped title belongs to no classification: the badges go until the next draft. the
    // autogrow event a draft fires on the title carries no change, so the badges survive it
    title.addEventListener('input', () => { if (title.value !== state.title) state.kind = state.priority = ''; state.title = title.value; saveSoon(); });
    body.addEventListener('input', () => { state.body = body.value; saveSoon(); });
    note.addEventListener('input', () => { state.note = note.value; saveSoon(); });
    $('#gh-submit').addEventListener('click', submit);
    $('#gh-done').addEventListener('mousedown', (e) => { e.preventDefault(); e.stopPropagation(); setEdit(false); });

    HUD.on('state', (m) => {
      configured = m.githubConfigured !== false;
      voiceChord = typeof m.voiceChord === 'string' ? m.voiceChord : '';
      llm = { status: m.llm || 'off', reason: m.llmReason || '' };
      // keep what is being typed if the companion merely reconnected
      const typing = title.value || body.value || note.value;
      applyState(typing ? { ...m.github, title: title.value, body: body.value, note: note.value } : m.github, !typing);
      onShow();
      // (re)connected: the list may have been closed against while the companion was away.
      // onShow only asks when the list is on screen; this asks regardless so the tab is
      // already right when it is next opened
      pruneResolved(true);
    });
    HUD.on('llm.status', (m) => { llm = { status: m.status || 'off', reason: m.reason || '' }; renderLlm(); });
    // the token or the repo list changed in config.json (the settings sheet, or a hand edit):
    // the lists the old token fetched are dropped and the tab shows the form or the setup help
    HUD.on('gh.configured', /** @param {{on: boolean}} m - whether a token is set now @returns {void} */ (m) => {
      configured = !!m.on;
      repos = null; labels = null; labelsFor = '';
      onShow();
    });
    // each tool call of a running exploration, for the status line ("read_file src/…")
    HUD.on('llm.enrich.progress', (m) => {
      if (!enriching || !state.repo) return;
      const arg = m.args?.path || m.args?.pattern || '';
      status(`Exploring ${shortRepo(state.repo)}: ${m.tool}${arg ? ` ${arg}` : ''} (${m.calls})`, 'busy');
    });
    // another wallpaper instance filed something: only the shared list is taken, never its draft
    HUD.on('store', (m) => { if (m.key === 'github' && m.value) { state.recent = m.value.recent || []; renderRecent(); } });
    HUD.on('disconnected', () => { repos = null; labels = null; labelsFor = ''; });
    HUD.on('voice', onVoice);
    // the "2m" on the filed cards would otherwise freeze at the time of the last render
    setInterval(() => { if ($('#gh-recent').offsetParent) renderRecent(); }, 60000);
    // and every few minutes the cards on screen are checked against github, so an issue
    // closed while the tab sat open goes away on its own
    setInterval(() => { if ($('#gh-recent').offsetParent) pruneResolved(true); }, PRUNE_MS);
    // refit on anything that can change the tab's height: the card and recent list re-rendering,
    // parts shown or hidden (class), fields auto-growing (style), status text, the tab itself
    // being shown or hidden. fit() mutates nothing in here, so it cannot retrigger itself
    new MutationObserver(fitSoon).observe($('#gh-form').closest('.tab-body'),
      { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['class', 'style'] });
    // a new width rewraps the text; after a user resize the height goes back to the content's
    $('#w-todo').addEventListener('win-resized', fitSoon);
    window.addEventListener('resize', fitSoon);
    applyState(null, true);
  }

  // editable fields of the tab, in tab-key order: the capture box while the model is there,
  // the form fields while they are shown
  const fields = () => (configured ? $$('#gh-form .hud-input').filter((el) => (el.id === 'gh-note' ? llmAvailable() : showFields())) : []);

  return { start, onKey, onEdit, onShow, defaultField, fields };
})();
