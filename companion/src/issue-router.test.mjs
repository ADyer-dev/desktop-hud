// unit tests for issue-router.js: one issues-tab api over github.js and local-issues.js. each
// backend is replaced by a fake that records what it was asked.
//   node --test companion/src/issue-router.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IssueRouter } from './issue-router.js';

/**
 * Builds a fake backend that answers from fixed lists and records every call.
 *
 * @param {{configured?: boolean, repos?: Array<{repo: string}>, fail?: Error|null}} opts - whether it is
 *   set up, the repos it owns, and an error every call throws instead of answering
 * @returns {{calls: Array<[string, unknown]>, configured: boolean, repos: Function, has: Function, labels: Function, createIssue: Function, issueStates: Function, open: Function}}
 *   the fake, shaped like GitHub and LocalIssues
 * @example
 * const gh = fake({ repos: [{ repo: 'octo/a' }] });
 */
function fake({ configured = true, repos = [], fail = null }) {
  const calls = [];
  /**
   * Records a call, then throws the configured error or returns the answer.
   *
   * @param {string} name - method name
   * @param {unknown} arg - its argument
   * @param {unknown} value - what to resolve
   * @returns {Promise<unknown>} the value
   */
  const answer = async (name, arg, value) => {
    calls.push([name, arg]);
    if (fail) throw fail;
    return value;
  };
  return {
    calls,
    configured,
    repos: (force) => answer('repos', force, repos),
    has: async (repo) => repos.some((r) => r.repo === repo),
    labels: (repo) => answer('labels', repo, [{ name: `${repo}-label`, color: '888888', description: '' }]),
    createIssue: (m) => answer('createIssue', m, { repo: m.repo, filed: true }),
    issueStates: (refs) => answer('issueStates', refs, refs.map((r) => ({ ...r, state: 'closed' }))),
    open: (arg) => { calls.push(['open', arg]); return true; },
  };
}

const GH = [{ repo: 'octo/a' }];
const LOCAL = [{ repo: 'local/print-o-matic', local: true }];

test('repos is the github list followed by the local list', async () => {
  const r = new IssueRouter({ github: fake({ repos: GH }), local: fake({ repos: LOCAL }) });
  assert.deepEqual(await r.repos(false), [...GH, ...LOCAL]);
});

test('with no github token the local repos still list, and github is not asked', async () => {
  const github = fake({ configured: false, repos: GH });
  const r = new IssueRouter({ github, local: fake({ repos: LOCAL }) });
  assert.deepEqual(await r.repos(false), LOCAL);
  assert.equal(github.calls.length, 0);
  assert.equal(r.configured, true);
});

test('github failing still lists the local repos; with no local repos the github error stands', async () => {
  const down = new Error('github request failed: offline');
  assert.deepEqual(await new IssueRouter({ github: fake({ repos: GH, fail: down }), local: fake({ repos: LOCAL }), log: () => {} }).repos(false), LOCAL);
  await assert.rejects(new IssueRouter({ github: fake({ repos: GH, fail: down }), local: fake({ repos: [] }), log: () => {} }).repos(false), /offline/);
});

test('configured is false only when there is no token and no local repo', async () => {
  assert.equal(new IssueRouter({ github: fake({ configured: false }), local: fake({ configured: true, repos: [] }), localCount: () => 0 }).configured, false);
  assert.equal(new IssueRouter({ github: fake({ configured: false }), local: fake({ configured: true }), localCount: () => 1 }).configured, true);
  assert.equal(new IssueRouter({ github: fake({ configured: true }), local: fake({ configured: false }), localCount: () => 0 }).configured, true);
});

test('labels and createIssue go to the backend that owns the repo', async () => {
  const github = fake({ repos: GH });
  const local = fake({ repos: LOCAL });
  const r = new IssueRouter({ github, local });
  assert.equal((await r.labels('local/print-o-matic', false))[0].name, 'local/print-o-matic-label');
  assert.equal((await r.labels('octo/a', false))[0].name, 'octo/a-label');
  await r.createIssue({ repo: 'local/print-o-matic', title: 't' });
  await r.createIssue({ repo: 'octo/a', title: 't' });
  assert.deepEqual(local.calls.map((c) => c[0]), ['labels', 'createIssue']);
  assert.deepEqual(github.calls.map((c) => c[0]), ['labels', 'createIssue']);
});

test('issueStates sends numbered refs to github and id refs to local, and merges the answers', async () => {
  const github = fake({ repos: GH });
  const local = fake({ repos: LOCAL });
  const states = await new IssueRouter({ github, local }).issueStates([
    { repo: 'octo/a', number: 3 },
    { repo: 'local/print-o-matic', id: '92fc429' },
  ]);
  assert.deepEqual(github.calls, [['issueStates', [{ repo: 'octo/a', number: 3 }]]]);
  assert.deepEqual(local.calls, [['issueStates', [{ repo: 'local/print-o-matic', id: '92fc429' }]]]);
  assert.equal(states.length, 2);
});

test('issueStates keeps one side answering when the other fails', async () => {
  const states = await new IssueRouter({ github: fake({ fail: new Error('down') }), local: fake({ repos: LOCAL }), log: () => {} })
    .issueStates([{ repo: 'octo/a', number: 3 }, { repo: 'local/print-o-matic', id: '92fc429' }]);
  assert.deepEqual(states, [{ repo: 'local/print-o-matic', id: '92fc429', state: 'closed' }]);
});

test('open takes a github url or a local { repo, id }', async () => {
  const github = fake({});
  const local = fake({ repos: LOCAL });
  const r = new IssueRouter({ github, local });
  await r.open({ url: 'https://github.com/octo/a/issues/3' });
  await r.open({ repo: 'local/print-o-matic', id: '92fc429' });
  assert.deepEqual(github.calls, [['open', 'https://github.com/octo/a/issues/3']]);
  assert.deepEqual(local.calls, [['open', { repo: 'local/print-o-matic', id: '92fc429' }]]);
});
