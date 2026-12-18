'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  COMMENT_MARKER,
  buildComment,
  decide,
  parseClosingReferences,
  readOptions,
  run,
} = require('../src/gate.js');

// --- Fakes

function notFound() {
  const error = new Error('Not Found');
  error.status = 404;
  return error;
}

// permissions: { login: 'admin' | 'maintain' | 'write' | 'triage' | 'read' }
// linked:      issues returned by GitHub's PR-to-issue links (GraphQL)
// rest:        issues returned by the REST API, keyed by number
function fakeGithub({ permissions = {}, linked = [], rest = {}, failClose = null, failPermission = null } = {}) {
  const calls = { graphql: 0, comments: [], updates: [], addLabels: [], removeLabel: [] };
  return {
    calls,
    graphql: async () => {
      calls.graphql += 1;
      return { repository: { pullRequest: { closingIssuesReferences: { nodes: linked } } } };
    },
    rest: {
      repos: {
        getCollaboratorPermissionLevel: async ({ username }) => {
          if (failPermission) throw failPermission;
          const role = permissions[username];
          if (!role) throw notFound();
          const permission = role === 'maintain' ? 'write' : role === 'triage' ? 'read' : role;
          return { data: { permission, role_name: role } };
        },
      },
      issues: {
        get: async ({ issue_number: number }) => {
          if (!rest[number]) throw notFound();
          return { data: rest[number] };
        },
        createComment: async (args) => {
          if (failClose) throw failClose;
          calls.comments.push(args);
          return { data: {} };
        },
        addLabels: async (args) => {
          calls.addLabels.push(args);
          return { data: [] };
        },
        removeLabel: async (args) => {
          calls.removeLabel.push(args);
          return { data: [] };
        },
      },
      pulls: {
        update: async (args) => {
          calls.updates.push(args);
          return { data: {} };
        },
      },
    },
  };
}

function fakeCore() {
  return {
    logs: [],
    outputs: {},
    info(message) {
      this.logs.push(message);
    },
    setOutput(name, value) {
      this.outputs[name] = value;
    },
  };
}

function linkedIssue(number, { state = 'OPEN', labels = ['ready'], assignees = [], repo = 'metacall/core' } = {}) {
  return {
    number,
    state,
    repository: { nameWithOwner: repo },
    labels: { nodes: labels.map((name) => ({ name })) },
    assignees: { nodes: assignees.map((login) => ({ login })) },
  };
}

function restIssue(
  number,
  { state = 'open', labels = ['ready'], assignees = [], isPullRequest = false, repo = 'metacall/core' } = {},
) {
  const issue = {
    number,
    state,
    repository_url: `https://api.github.com/repos/${repo}`,
    labels: labels.map((name) => ({ name })),
    assignees: assignees.map((login) => ({ login })),
  };
  if (isPullRequest) issue.pull_request = { url: 'https://example.invalid' };
  return issue;
}

function prContext({
  action = 'opened',
  author = 'outsider',
  authorType = 'User',
  sender,
  body = '',
  base = 'develop',
  draft = false,
} = {}) {
  return {
    eventName: 'pull_request_target',
    repo: { owner: 'metacall', repo: 'core' },
    payload: {
      action,
      sender: { login: sender || author },
      repository: { default_branch: 'develop', full_name: 'metacall/core' },
      pull_request: {
        number: 42,
        state: 'open',
        draft,
        body,
        user: { login: author, type: authorType },
        base: { ref: base },
      },
    },
  };
}

function issueContext({ action = 'opened', labels = [], label, state = 'open' } = {}) {
  return {
    eventName: 'issues',
    repo: { owner: 'metacall', repo: 'core' },
    payload: {
      action,
      label: label ? { name: label } : undefined,
      issue: { number: 7, state, labels: labels.map((name) => ({ name })) },
    },
  };
}

function options(overrides = {}) {
  return {
    readyLabels: ['ready'],
    requireAssignee: true,
    contributingUrl: 'https://github.com/metacall/core/blob/develop/.github/CONTRIBUTING.md',
    allowlist: [],
    labelNewIssues: false,
    needsReadyLabel: 'needs-ready',
    ...overrides,
  };
}

async function gate({ github = fakeGithub(), context = prContext(), opts = options() } = {}) {
  const core = fakeCore();
  const outcome = await run({ github, context, core, options: opts });
  return { outcome, github, core };
}

// --- Parsing the PR description

test('parses closing keywords in any case, with or without a colon', () => {
  const body = 'Fixes #1\ncloses #2\nRESOLVED #3\nFix: #4\nclosed #5\nresolves #6';
  assert.deepEqual(parseClosingReferences(body, 'metacall/core'), [1, 2, 3, 4, 5, 6]);
});

test('ignores references without a closing keyword', () => {
  assert.deepEqual(parseClosingReferences('Related to #12, see #13', 'metacall/core'), []);
});

test('ignores keywords inside a longer word', () => {
  assert.deepEqual(parseClosingReferences('Prefixes #12', 'metacall/core'), []);
});

test('accepts same-repo owner/repo#N and URLs, ignores other repos', () => {
  const body = [
    'Fixes metacall/core#7',
    'Fixes MetaCall/Core#8',
    'Fixes https://github.com/metacall/core/issues/9',
    'Fixes metacall/faas#10',
    'Fixes https://github.com/metacall/faas/issues/11',
  ].join('\n');
  assert.deepEqual(parseClosingReferences(body, 'metacall/core'), [7, 8, 9]);
});

test('ignores template comments and the unfilled template placeholder', () => {
  const body = '<!-- e.g. Fixes #123 -->\nFixes #(issue_no)';
  assert.deepEqual(parseClosingReferences(body, 'metacall/core'), []);
});

test('returns each issue once', () => {
  assert.deepEqual(parseClosingReferences('Fixes #3 and closes #3', 'metacall/core'), [3]);
});

test('handles an empty description', () => {
  assert.deepEqual(parseClosingReferences(null, 'metacall/core'), []);
});

// --- Options and decisions

test('readOptions applies defaults', () => {
  assert.deepEqual(readOptions({}), {
    readyLabels: ['ready'],
    requireAssignee: false,
    contributingUrl: '',
    allowlist: [],
    labelNewIssues: false,
    needsReadyLabel: 'needs-ready',
  });
});

test('readOptions parses lists and booleans', () => {
  const parsed = readOptions({
    GATE_READY_LABELS: 'ready, good first issue',
    GATE_REQUIRE_ASSIGNEE: 'true',
    GATE_ALLOWLIST: 'Alice\nbob, ',
    GATE_LABEL_NEW_ISSUES: 'TRUE',
    GATE_NEEDS_READY_LABEL: 'triage',
  });
  assert.deepEqual(parsed.readyLabels, ['ready', 'good first issue']);
  assert.equal(parsed.requireAssignee, true);
  assert.deepEqual(parsed.allowlist, ['alice', 'bob']);
  assert.equal(parsed.labelNewIssues, true);
  assert.equal(parsed.needsReadyLabel, 'triage');
});

test('decide reports the failure closest to passing', () => {
  const issues = [
    { number: 1, state: 'closed', labels: ['ready'], assignees: [] },
    { number: 2, state: 'open', labels: [], assignees: [] },
    { number: 3, state: 'open', labels: ['ready'], assignees: ['someone-else'] },
  ];
  const verdict = decide(issues, 'outsider', options());
  assert.equal(verdict.ok, false);
  assert.equal(verdict.reason, 'the linked issue #3 is not assigned to you');
});

test('buildComment includes the reason, the rules and the contributing link', () => {
  const body = buildComment('the linked issue #3 is not assigned to you', options());
  assert.ok(body.startsWith(COMMENT_MARKER));
  assert.match(body, /\*\*the linked issue #3 is not assigned to you\*\*/);
  assert.match(body, /labeled `ready` by a maintainer, and assigned to you/);
  assert.match(body, /ask to be assigned/);
  assert.match(body, /open a new PR with `Fixes #N`/);
  assert.doesNotMatch(body, /reopen/);
  assert.match(body, /\[contributing guidelines\]\(https:\/\/github\.com\/metacall\/core/);
});

test('buildComment adapts when assignment is not required and no link is set', () => {
  const body = buildComment('the linked issue #3 is closed', options({ requireAssignee: false, contributingUrl: '' }));
  assert.match(body, /open and labeled `ready` by a maintainer\./);
  assert.doesNotMatch(body, /assigned/);
  assert.doesNotMatch(body, /contributing guidelines/);
});

// --- Pull requests: closed

async function assertClosed(result, reason) {
  const { outcome, github, core } = await result;
  assert.equal(outcome.result, 'closed');
  assert.equal(outcome.reason, reason);
  assert.equal(core.outputs.result, 'closed');
  assert.equal(github.calls.comments.length, 1);
  assert.match(github.calls.comments[0].body, new RegExp(`\\*\\*${reason}\\*\\*`));
  assert.deepEqual(github.calls.updates, [{ owner: 'metacall', repo: 'core', pull_number: 42, state: 'closed' }]);
}

test('closes a PR that links no issue', async () => {
  await assertClosed(gate(), 'it does not link an issue in this repository');
});

test('closes a PR whose issue is closed', async () => {
  const github = fakeGithub({ linked: [linkedIssue(5, { state: 'CLOSED', assignees: ['outsider'] })] });
  await assertClosed(gate({ github }), 'the linked issue #5 is closed');
});

test('closes a PR whose issue is not ready', async () => {
  const github = fakeGithub({ linked: [linkedIssue(5, { labels: ['bug'], assignees: ['outsider'] })] });
  await assertClosed(gate({ github }), 'the linked issue #5 is not labeled `ready`');
});

test('closes a PR whose issue is not assigned to the author', async () => {
  const github = fakeGithub({ linked: [linkedIssue(5)] });
  await assertClosed(gate({ github }), 'the linked issue #5 is not assigned to you');
});

test('closes a PR whose issue is assigned to someone else', async () => {
  const github = fakeGithub({ linked: [linkedIssue(5, { assignees: ['someone-else'] })] });
  await assertClosed(gate({ github }), 'the linked issue #5 is not assigned to you');
});

test('drafts are checked like any other PR', async () => {
  await assertClosed(gate({ context: prContext({ draft: true }) }), 'it does not link an issue in this repository');
});

test('a description reference to a PR number does not count as an issue', async () => {
  const github = fakeGithub({ rest: { 9: restIssue(9, { assignees: ['outsider'], isPullRequest: true }) } });
  await assertClosed(
    gate({ github, context: prContext({ body: 'Fixes #9' }) }),
    'it does not link an issue in this repository',
  );
});

test('a description reference to a missing issue does not count', async () => {
  await assertClosed(
    gate({ context: prContext({ body: 'Fixes #404' }) }),
    'it does not link an issue in this repository',
  );
});

test('a description reference to an issue transferred to another repository does not count', async () => {
  // GitHub redirects a transferred issue to its new repository.
  const github = fakeGithub({ rest: { 5: restIssue(5, { assignees: ['outsider'], repo: 'metacall/faas' }) } });
  await assertClosed(
    gate({ github, context: prContext({ body: 'Fixes #5' }) }),
    'it does not link an issue in this repository',
  );
});

test('linked issues from another repository are ignored', async () => {
  const github = fakeGithub({ linked: [linkedIssue(5, { assignees: ['outsider'], repo: 'metacall/faas' })] });
  await assertClosed(gate({ github }), 'it does not link an issue in this repository');
});

test('the author reopening their own PR is checked again', async () => {
  await assertClosed(
    gate({ context: prContext({ action: 'reopened' }) }),
    'it does not link an issue in this repository',
  );
});

test('a user with only triage or read access is not exempt', async () => {
  const github = fakeGithub({ permissions: { outsider: 'triage' } });
  await assertClosed(gate({ github }), 'it does not link an issue in this repository');
});

test('a 403 while closing explains the missing permission', async () => {
  const forbidden = new Error('Resource not accessible by integration');
  forbidden.status = 403;
  const github = fakeGithub({ failClose: forbidden });
  await assert.rejects(gate({ github }), /pull_request_target.*pull-requests: write/);
});

test('a 403 while reading the author permission explains the problem', async () => {
  const forbidden = new Error('Resource not accessible by integration');
  forbidden.status = 403;
  const github = fakeGithub({ failPermission: forbidden });
  await assert.rejects(gate({ github }), /Could not read @outsider's permission on metacall\/core \(403\)/);
  assert.equal(github.calls.updates.length, 0);
});

// --- Pull requests: passed

async function assertPassed(result) {
  const { outcome, github } = await result;
  assert.equal(outcome.result, 'passed');
  assert.equal(github.calls.comments.length, 0);
  assert.equal(github.calls.updates.length, 0);
}

test('passes a PR linked to a ready issue assigned to the author', async () => {
  const github = fakeGithub({ linked: [linkedIssue(5, { assignees: ['outsider'] })] });
  await assertPassed(gate({ github }));
});

test('assignee matching ignores case', async () => {
  const github = fakeGithub({ linked: [linkedIssue(5, { assignees: ['OutSider'] })] });
  await assertPassed(gate({ github }));
});

test('passes when one of several linked issues is valid', async () => {
  const github = fakeGithub({
    linked: [linkedIssue(4, { state: 'CLOSED' }), linkedIssue(5, { assignees: ['outsider'] })],
  });
  await assertPassed(gate({ github }));
});

test('passes without assignment when require-assignee is off', async () => {
  const github = fakeGithub({ linked: [linkedIssue(5)] });
  await assertPassed(gate({ github, opts: options({ requireAssignee: false }) }));
});

test('accepts any of several ready labels', async () => {
  const github = fakeGithub({ linked: [linkedIssue(5, { labels: ['Good First Issue'], assignees: ['outsider'] })] });
  await assertPassed(gate({ github, opts: options({ readyLabels: ['ready', 'good first issue'] }) }));
});

test('falls back to the description when GitHub has no link (non-default branch)', async () => {
  const github = fakeGithub({ rest: { 5: restIssue(5, { assignees: ['outsider'] }) } });
  await assertPassed(gate({ github, context: prContext({ body: 'Fixes #5', base: 'release/1.0' }) }));
});

// --- Pull requests: exempt and skipped

async function assertExempt(result) {
  const { outcome, github } = await result;
  assert.equal(outcome.result, 'exempt');
  assert.equal(github.calls.graphql, 0);
  assert.equal(github.calls.comments.length, 0);
  assert.equal(github.calls.updates.length, 0);
}

for (const role of ['admin', 'maintain', 'write']) {
  test(`exempts an author with ${role} access`, async () => {
    await assertExempt(gate({ github: fakeGithub({ permissions: { outsider: role } }) }));
  });
}

test('exempts bots', async () => {
  await assertExempt(gate({ context: prContext({ author: 'dependabot[bot]', authorType: 'Bot' }) }));
});

test('exempts allowlisted authors, ignoring case', async () => {
  await assertExempt(gate({ context: prContext({ author: 'Trusted' }), opts: options({ allowlist: ['trusted'] }) }));
});

test('skips the check when a maintainer reopens the PR', async () => {
  const github = fakeGithub({ permissions: { viferga: 'admin' } });
  await assertExempt(gate({ github, context: prContext({ action: 'reopened', sender: 'viferga' }) }));
});

test('does not skip the check when a non-maintainer reopens the PR', async () => {
  const { outcome } = await gate({ context: prContext({ action: 'reopened', sender: 'random-user' }) });
  assert.equal(outcome.result, 'closed');
});

for (const action of ['synchronize', 'edited', 'labeled', 'ready_for_review']) {
  test(`ignores the "${action}" action`, async () => {
    const { outcome, github } = await gate({ context: prContext({ action }) });
    assert.equal(outcome.result, 'skipped');
    assert.equal(github.calls.updates.length, 0);
  });
}

test('ignores unrelated events', async () => {
  const { outcome } = await gate({ context: { eventName: 'push', repo: { owner: 'metacall', repo: 'core' }, payload: {} } });
  assert.equal(outcome.result, 'skipped');
});

// --- Issues: needs-ready label

const labeling = options({ labelNewIssues: true });

test('does nothing on issues when label-new-issues is off', async () => {
  const { outcome, github } = await gate({ context: issueContext() });
  assert.equal(outcome.result, 'skipped');
  assert.equal(github.calls.addLabels.length, 0);
});

test('labels a new issue that is not ready', async () => {
  const { outcome, github } = await gate({ context: issueContext(), opts: labeling });
  assert.equal(outcome.result, 'labeled');
  assert.deepEqual(github.calls.addLabels, [{ owner: 'metacall', repo: 'core', issue_number: 7, labels: ['needs-ready'] }]);
});

test('does not label a new issue that is already ready', async () => {
  const { outcome, github } = await gate({ context: issueContext({ labels: ['ready'] }), opts: labeling });
  assert.equal(outcome.result, 'skipped');
  assert.equal(github.calls.addLabels.length, 0);
});

test('removes needs-ready once ready is added', async () => {
  const context = issueContext({ action: 'labeled', label: 'ready', labels: ['ready', 'needs-ready'] });
  const { outcome, github } = await gate({ context, opts: labeling });
  assert.equal(outcome.result, 'labeled');
  assert.deepEqual(github.calls.removeLabel, [{ owner: 'metacall', repo: 'core', issue_number: 7, name: 'needs-ready' }]);
});

test('adds needs-ready back when ready is removed', async () => {
  const context = issueContext({ action: 'unlabeled', label: 'ready', labels: ['bug'] });
  const { outcome, github } = await gate({ context, opts: labeling });
  assert.equal(outcome.result, 'labeled');
  assert.equal(github.calls.addLabels.length, 1);
});

test('does not start labeling old issues on unrelated label changes', async () => {
  const context = issueContext({ action: 'labeled', label: 'bug', labels: ['bug'] });
  const { outcome, github } = await gate({ context, opts: labeling });
  assert.equal(outcome.result, 'skipped');
  assert.equal(github.calls.addLabels.length, 0);
});

test('leaves closed issues alone', async () => {
  const { outcome, github } = await gate({ context: issueContext({ state: 'closed' }), opts: labeling });
  assert.equal(outcome.result, 'skipped');
  assert.equal(github.calls.addLabels.length, 0);
});
