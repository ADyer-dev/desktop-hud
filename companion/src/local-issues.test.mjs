// unit tests for local-issues.js: the issues tab's backend for repos with no github remote,
// backed by git-bug (issues stored in the repo's own git data). most tests replace the command
// runner with a fake that answers like git-bug v0.11.0 does; the last one runs the real binary
// in a throwaway repo and is skipped when install.ps1 has not downloaded it.
//   node --test companion/src/local-issues.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { LocalIssues, LocalIssuesError, resolveLocalRepos, logOnce } from './local-issues.js';

const EXE = 'C:\\hud\\runtime\\git-bug\\git-bug.exe';
// GIT_BUG_EXE points the real-binary test at an installed git-bug elsewhere (a worktree has none)
const REAL_EXE = process.env.GIT_BUG_EXE || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'runtime', 'git-bug', 'git-bug.exe');
const DIRS = { 'local/home-server': 'C:\\p\\home-server', 'local/print-o-matic': 'C:\\p\\print-o-matic' };
const noLog = () => {};

/**
 * Builds a fake command runner that answers like git and git-bug v0.11.0, keeping each repo's
 * issues in memory and recording every call.
 *
 * @param {{identity?: boolean, failLabel?: boolean, bugs?: Record<string, Array<{human_id: string, status: string, labels: string[]|null, title: string}>>}} [opts] -
 *   identity: whether a git-bug identity already exists in every repo; failLabel: make
 *   `bug label new` fail; bugs: issues already present, per checkout dir
 * @returns {{run: (cmd: string, args: string[], o: {cwd: string, input?: string}) => Promise<string>, calls: Array<{cmd: string, args: string[], cwd: string, input?: string}>}}
 *   the runner and its call log
 * @example
 * const { run, calls } = fakeRunner({ identity: false });
 */
function fakeRunner({ identity = true, failLabel = false, bugs = {} } = {}) {
  const calls = [];
  const state = new Map();
  let next = 0x92fc429;
  /**
   * The in-memory state of one checkout, created on first use from the fixture issues.
   *
   * @param {string} dir - checkout dir
   * @returns {{identity: boolean, bugs: Array<{id: string, human_id: string, status: string, labels: string[]|null, title: string}>}} its state
   */
  const repoState = (dir) => {
    if (!state.has(dir)) state.set(dir, { identity, bugs: (bugs[dir] || []).map((b) => ({ ...b, id: b.human_id.padEnd(64, '0') })) });
    return state.get(dir);
  };
  /**
   * An error shaped like a failed command: message plus stderr.
   *
   * @param {string} stderr - the command's stderr
   * @returns {Error} the error to throw
   */
  const fail = (stderr) => Object.assign(new Error(`command failed: ${stderr}`), { stderr });
  /**
   * Answers one command the way the real tools would.
   *
   * @param {string} cmd - the executable
   * @param {string[]} args - its arguments
   * @param {{cwd: string, input?: string}} o - working directory and stdin text
   * @returns {Promise<string>} stdout
   * @throws {Error} with a stderr property, like a non-zero exit
   */
  const run = async (cmd, args, o) => {
    calls.push({ cmd, args, cwd: o.cwd, input: o.input });
    const s = repoState(o.cwd);
    const a = args.join(' ');
    if (cmd === 'git' && a === 'config user.name') return 'Probe Person\n';
    if (cmd === 'git' && a === 'config user.email') return 'probe@example.invalid\n';
    if (cmd !== EXE) throw fail(`unexpected command ${cmd}`);
    if (a === 'bug --format json') return JSON.stringify(s.bugs.map(({ id, human_id, status, labels, title }) => ({ id, human_id, status, labels, title })));
    if (args[0] === 'bug' && args[1] === 'new') {
      if (!s.identity) throw fail('Error: No identity is set.\nTo interact with bugs, an identity first needs to be created');
      const human_id = (next++).toString(16).padStart(7, '0');
      s.bugs.push({ id: human_id.padEnd(64, '0'), human_id, status: 'open', labels: null, title: args[args.indexOf('-t') + 1] });
      return `${human_id} created\n`;
    }
    if (args[0] === 'user' && args[1] === 'new') { s.identity = true; return '\n309a8b82\n'; }
    if (args[0] === 'bug' && args[1] === 'label' && args[2] === 'new') {
      if (failLabel) throw fail('Error: label failed');
      const b = s.bugs.find((x) => x.id.startsWith(args[3]));
      b.labels = [...(b.labels || []), ...args.slice(4)];
      return args.slice(4).map((l) => `label ${l} added`).join('\n');
    }
    throw fail(`unexpected git-bug args ${a}`);
  };
  return { run, calls };
}

/**
 * Builds a LocalIssues over the two fixture repos with a fake runner.
 *
 * @param {Parameters<typeof fakeRunner>[0]} [opts] - fake runner options
 * @param {Record<string, unknown>} [cfg] - the github config section
 * @returns {{li: LocalIssues, calls: ReturnType<typeof fakeRunner>['calls'], launched: Array<{dir: string, args: string[]}>}}
 *   the instance, the runner's call log, and what open() launched
 * @example
 * const { li, calls } = make({ identity: false });
 */
function make(opts, cfg = {}) {
  const { run, calls } = fakeRunner(opts);
  const launched = [];
  const li = new LocalIssues(cfg, {
    exe: EXE,
    exists: () => true,
    listRepos: async () => Object.entries(DIRS).map(([repo, dir]) => ({ repo, dir })),
    run,
    launch: (dir, args) => { launched.push({ dir, args }); },
    log: noLog,
  });
  return { li, calls, launched };
}

/**
 * The git-bug calls from a call log, each as its space-joined arguments.
 *
 * @param {Array<{cmd: string, args: string[]}>} calls - the fake runner's call log
 * @returns {string[]} one string per git-bug call
 * @example
 * gitBugCalls(calls).includes('bug label new 92fc429 bug');
 */
const gitBugCalls = (calls) => calls.filter((c) => c.cmd === EXE).map((c) => c.args.join(' '));

test('repos lists the local-only checkouts as local/<folder>, marked local', async () => {
  const { li } = make();
  assert.deepEqual(await li.repos(false), [
    { repo: 'local/home-server', local: true },
    { repo: 'local/print-o-matic', local: true },
  ]);
  assert.equal(await li.has('local/home-server'), true);
  assert.equal(await li.has('octo/desktop-hud'), false);
});

test('repos drops names that are not local/<safe folder name>', async () => {
  const li = new LocalIssues({}, {
    exe: EXE, exists: () => true, run: async () => '', launch: () => {}, log: noLog,
    listRepos: async () => [{ repo: 'local/ok', dir: 'C:\\p\\ok' }, { repo: 'local/../x', dir: 'C:\\x' }, { repo: 'octo/a', dir: 'C:\\a' }, { repo: 'local/a b', dir: 'C:\\ab' }],
  });
  assert.deepEqual((await li.repos(false)).map((r) => r.repo), ['local/ok']);
});

test('without the git-bug binary every call fails with a fix the user can act on', async () => {
  const li = new LocalIssues({}, { exe: EXE, exists: () => false, listRepos: async () => [], run: async () => '', launch: () => {}, log: noLog });
  assert.equal(li.configured, false);
  await assert.rejects(li.repos(false), (e) => e instanceof LocalIssuesError && /git-bug is not installed/.test(e.message) && /install\.ps1/.test(e.message));
});

test('labels are the default set plus labels the repo already uses, each once, with a color', async () => {
  const { li } = make({ bugs: { 'C:\\p\\home-server': [{ human_id: 'aaaaaaa', status: 'open', labels: ['bug', 'nas'], title: 't' }] } }, { localLabels: ['bug', 'feature'] });
  const labels = await li.labels('local/home-server', false);
  assert.deepEqual(labels.map((l) => l.name), ['bug', 'feature', 'nas']);
  for (const l of labels) assert.match(l.color, /^[0-9a-f]{6}$/);
});

test('labels for a repo outside the list is refused', async () => {
  const { li } = make();
  await assert.rejects(li.labels('local/nope', false), /not in the allowed list/);
});

// -m, not -F: with -F git-bug ignores -t, takes the first line as the title and drops '#' lines
test('createIssue files title and body as -t and -m, then adds the labels, in the repo dir', async () => {
  const { li, calls } = make({}, { labels: ['hud'], localLabels: ['bug', 'hud'] });
  const issue = await li.createIssue({ repo: 'local/home-server', labels: ['bug'], title: '  NAS\nfan   loud ', body: '## Steps\nline one' });
  assert.deepEqual(issue, { repo: 'local/home-server', id: '92fc429', title: 'NAS fan loud', local: true });
  const create = calls.find((c) => c.cmd === EXE && c.args[1] === 'new');
  assert.deepEqual(create.args, ['bug', 'new', '--non-interactive', '-t', 'NAS fan loud', '-m', '## Steps\nline one\n\n---\n<sub>filed from desktop hud</sub>']);
  assert.equal(create.cwd, 'C:\\p\\home-server');
  assert.ok(gitBugCalls(calls).includes('bug label new 92fc429 hud bug'));
});

test('a body is capped at 25000 chars so the git-bug command line fits the windows limit', async () => {
  const { li, calls } = make();
  await li.createIssue({ repo: 'local/home-server', labels: [], title: 't', body: 'a'.repeat(40_000) });
  const body = calls.find((c) => c.cmd === EXE && c.args[1] === 'new').args.at(-1);
  assert.ok(body.length <= 25_000 + 60, `body is ${body.length} chars`);
  assert.match(body, /…\n\n---\n<sub>filed from desktop hud<\/sub>$/);
});

test('a quote-heavy body stays under the cap after windows escapes each quote', async () => {
  const { li, calls } = make();
  await li.createIssue({ repo: 'local/home-server', labels: [], title: 't', body: '"\\'.repeat(20_000) });
  const body = calls.find((c) => c.cmd === EXE && c.args[1] === 'new').args.at(-1);
  // node's windows quoting turns each " into \" and doubles a backslash run before a quote
  const escaped = body.replace(/(\\*)"/g, '$1$1\\"').length;
  assert.ok(escaped <= 25_000 + 60, `escaped body is ${escaped} chars`);
  assert.match(body, /…\n\n---\n<sub>filed from desktop hud<\/sub>$/);
});

test('reconfigure swaps the label settings without a restart and reports whether they changed', async () => {
  const { li, calls } = make({}, { labels: ['hud'], localLabels: ['bug'] });
  assert.equal(li.reconfigure({ labels: ['hud'], localLabels: ['bug'] }), false);
  assert.equal(li.reconfigure({ labels: ['ops'], localLabels: ['feature'] }), true);
  assert.deepEqual((await li.labels('local/home-server', false)).map((l) => l.name), ['feature']);
  await li.createIssue({ repo: 'local/home-server', labels: ['feature'], title: 't', body: '' });
  assert.ok(gitBugCalls(calls).includes('bug label new 92fc429 ops feature'));
});

test('logOnce writes each distinct line once', () => {
  const lines = [];
  const log = logOnce((m) => lines.push(m));
  log('skip a'); log('skip a'); log('skip b'); log('skip a');
  assert.deepEqual(lines, ['skip a', 'skip b']);
});

test('a repo with no git-bug identity gets one from its git name and email, then the issue is filed', async () => {
  const { li, calls } = make({ identity: false });
  const issue = await li.createIssue({ repo: 'local/home-server', labels: [], title: 'first', body: '' });
  assert.equal(issue.id, '92fc429');
  assert.ok(gitBugCalls(calls).includes('user new --non-interactive -n Probe Person -e probe@example.invalid'));
  assert.equal(gitBugCalls(calls).filter((a) => a.startsWith('bug new')).length, 2, 'one failed try, one retry');
});

test('createIssue refuses an unknown repo, an unknown label, and an empty title before running anything', async () => {
  const { li, calls } = make({}, { localLabels: ['bug'] });
  await assert.rejects(li.createIssue({ repo: 'local/nope', labels: [], title: 't', body: '' }), /not in the allowed list/);
  await assert.rejects(li.createIssue({ repo: 'local/home-server', labels: ['made-up'], title: 't', body: '' }), /label "made-up" does not exist in local\/home-server/);
  await assert.rejects(li.createIssue({ repo: 'local/home-server', labels: [], title: ' \n ', body: '' }), /title is required/);
  assert.equal(gitBugCalls(calls).filter((a) => a.startsWith('bug new')).length, 0);
});

test('a label failure after filing says the issue exists without its labels', async () => {
  const { li } = make({ failLabel: true }, { localLabels: ['bug'] });
  await assert.rejects(
    li.createIssue({ repo: 'local/home-server', labels: ['bug'], title: 't', body: '' }),
    (e) => e instanceof LocalIssuesError && /92fc429 was filed without its labels/.test(e.message),
  );
});

test('more than 10 issues a minute are refused', async () => {
  const { li } = make();
  for (let i = 0; i < 10; i++) await li.createIssue({ repo: 'local/home-server', labels: [], title: `t${i}`, body: '' });
  await assert.rejects(li.createIssue({ repo: 'local/home-server', labels: [], title: 't10', body: '' }), /rate limit/);
});

test('a second create while one is running is refused', async () => {
  const { li } = make();
  const first = li.createIssue({ repo: 'local/home-server', labels: [], title: 'a', body: '' });
  await assert.rejects(li.createIssue({ repo: 'local/home-server', labels: [], title: 'b', body: '' }), /still being filed/);
  await first;
});

test('issueStates lists each repo once and answers open, closed or gone; bad refs are left out', async () => {
  const { li, calls } = make({ bugs: { 'C:\\p\\home-server': [
    { human_id: 'aaaaaaa', status: 'open', labels: null, title: 'a' },
    { human_id: 'bbbbbbb', status: 'closed', labels: null, title: 'b' },
  ] } });
  const states = await li.issueStates([
    { repo: 'local/home-server', id: 'aaaaaaa' },
    { repo: 'local/home-server', id: 'bbbbbbb' },
    { repo: 'local/home-server', id: 'ccccccc' },
    { repo: 'local/home-server', id: 'not-hex' },
    { repo: 'local/nope', id: 'aaaaaaa' },
    { repo: 'local/home-server', number: 3 },
  ]);
  assert.deepEqual(states, [
    { repo: 'local/home-server', id: 'aaaaaaa', state: 'open' },
    { repo: 'local/home-server', id: 'bbbbbbb', state: 'closed' },
    { repo: 'local/home-server', id: 'ccccccc', state: 'gone' },
  ]);
  assert.equal(gitBugCalls(calls).filter((a) => a === 'bug --format json').length, 1);
});

test('open shows the issue with git-bug in its repo; a bad ref launches nothing', async () => {
  const { li, launched } = make();
  assert.equal(await li.open({ repo: 'local/home-server', id: 'aaaaaaa' }), true);
  assert.deepEqual(launched, [{ dir: 'C:\\p\\home-server', args: ['bug', 'show', 'aaaaaaa'] }]);
  assert.equal(await li.open({ repo: 'local/home-server', id: 'aaaaaaa & calc' }), false);
  assert.equal(await li.open({ repo: 'local/nope', id: 'aaaaaaa' }), false);
  assert.equal(launched.length, 1);
});

test('the real git-bug files, labels and reports an issue in a throwaway repo', { skip: !fs.existsSync(REAL_EXE) && 'git-bug not installed' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-local-issues-'));
  try {
    execFileSync('git', ['-C', dir, 'init', '-q']);
    execFileSync('git', ['-C', dir, 'config', 'user.name', 'Probe Person']);
    execFileSync('git', ['-C', dir, 'config', 'user.email', 'probe@example.invalid']);
    const li = new LocalIssues({ localLabels: ['bug'] }, { exe: REAL_EXE, listRepos: async () => [{ repo: 'local/probe', dir }], launch: () => {}, log: noLog });
    const issue = await li.createIssue({ repo: 'local/probe', labels: ['bug'], title: 'real issue', body: '## Steps\nline one\nline two "quoted"' });
    assert.match(issue.id, /^[0-9a-f]{7}$/);
    assert.deepEqual(await li.issueStates([{ repo: 'local/probe', id: issue.id }]), [{ repo: 'local/probe', id: issue.id, state: 'open' }]);
    const shown = JSON.parse(execFileSync(REAL_EXE, ['bug', 'show', issue.id, '--format', 'json'], { cwd: dir, encoding: 'utf8' }));
    assert.equal(shown.title, 'real issue');
    assert.deepEqual(shown.labels, ['bug']);
    assert.equal(shown.comments[0].message, '## Steps\nline one\nline two "quoted"\n\n---\n<sub>filed from desktop hud</sub>');
    execFileSync(REAL_EXE, ['bug', 'status', 'close', issue.id], { cwd: dir });
    assert.deepEqual(await li.issueStates([{ repo: 'local/probe', id: issue.id }]), [{ repo: 'local/probe', id: issue.id, state: 'closed' }]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveLocalRepos names each listed checkout local/<folder> and skips the rest with a log line', () => {
  const logged = [];
  const checkouts = new Set([path.resolve('C:/p/print-o-matic'), path.resolve('C:/q/print-o-matic'), path.resolve('C:/p/bad name')]);
  const list = resolveLocalRepos(
    ['C:/p/print-o-matic/', 'C:/p/not-a-repo', 42, 'C:/q/print-o-matic', 'C:/p/bad name'],
    { isCheckout: (dir) => checkouts.has(dir), log: (m) => logged.push(m) },
  );
  assert.deepEqual(list, [{ repo: 'local/print-o-matic', dir: path.resolve('C:/p/print-o-matic') }]);
  assert.equal(logged.length, 4);
  assert.ok(logged.some((m) => /not a git checkout/.test(m)));
  assert.ok(logged.some((m) => /same folder name/.test(m)));
});

test('resolveLocalRepos takes a missing or non-array setting as no repos', () => {
  assert.deepEqual(resolveLocalRepos(undefined, { isCheckout: () => true, log: noLog }), []);
  assert.deepEqual(resolveLocalRepos('C:/p/x', { isCheckout: () => true, log: noLog }), []);
});
