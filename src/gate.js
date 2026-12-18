'use strict';

// MetaCall contributing gate. See README.md for the rules.
// Never checks out or runs code from the pull request: it only reads
// metadata through the GitHub API.

const COMMENT_MARKER = '<!-- metacall/contributing-action -->';
const WRITE_ROLES = new Set(['admin', 'maintain', 'write']);

// "Fixes #12", "Fixes owner/repo#12" or "Fixes <issue URL>" (also Closes/Resolves).
const CLOSING_REFERENCE =
  /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\s+(?:https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/|([\w.-]+\/[\w.-]+)#|#)(\d+)\b/gi;

// Higher rank = closer to passing; its reason is the one shown.
const RANK = { closed: 1, notReady: 2, notAssigned: 3 };

function splitList(value) {
  return String(value || '')
    .split(/[,\n]/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function toBool(value) {
  return /^(true|yes|on|1)$/i.test(String(value || '').trim());
}

function readOptions(env) {
  const readyLabels = splitList(env.GATE_READY_LABELS);
  return {
    readyLabels: readyLabels.length > 0 ? readyLabels : ['ready'],
    requireAssignee: toBool(env.GATE_REQUIRE_ASSIGNEE),
    contributingUrl: String(env.GATE_CONTRIBUTING_URL || '').trim(),
    allowlist: splitList(env.GATE_ALLOWLIST).map((login) => login.toLowerCase()),
    labelNewIssues: toBool(env.GATE_LABEL_NEW_ISSUES),
    needsReadyLabel: String(env.GATE_NEEDS_READY_LABEL || '').trim() || 'needs-ready',
  };
}

// Examples inside template comments (<!-- Fixes #123 -->) do not count.
function parseClosingReferences(body, repository) {
  const text = String(body || '').replace(/<!--[\s\S]*?-->/g, '');
  const numbers = new Set();
  for (const match of text.matchAll(CLOSING_REFERENCE)) {
    const target = match[1] || match[2];
    if (target && target.toLowerCase() !== repository.toLowerCase()) continue;
    numbers.add(Number(match[3]));
  }
  return [...numbers];
}

function formatLabels(labels) {
  return labels.map((label) => `\`${label}\``).join(' or ');
}

function isReady(issue, readyLabels) {
  const wanted = new Set(readyLabels.map((label) => label.toLowerCase()));
  return issue.labels.some((label) => wanted.has(label.toLowerCase()));
}

function evaluateIssue(issue, author, options) {
  if (issue.state !== 'open') {
    return { ok: false, rank: RANK.closed, reason: `the linked issue #${issue.number} is closed` };
  }
  if (!isReady(issue, options.readyLabels)) {
    return {
      ok: false,
      rank: RANK.notReady,
      reason: `the linked issue #${issue.number} is not labeled ${formatLabels(options.readyLabels)}`,
    };
  }
  if (options.requireAssignee) {
    const assigned = issue.assignees.some((login) => login.toLowerCase() === author.toLowerCase());
    if (!assigned) {
      return {
        ok: false,
        rank: RANK.notAssigned,
        reason: `the linked issue #${issue.number} is not assigned to you`,
      };
    }
  }
  return { ok: true };
}

// One valid issue is enough.
function decide(issues, author, options) {
  if (issues.length === 0) {
    return { ok: false, reason: 'it does not link an issue in this repository' };
  }
  let best = null;
  for (const issue of issues) {
    const verdict = evaluateIssue(issue, author, options);
    if (verdict.ok) return { ok: true, issue: issue.number };
    if (!best || verdict.rank > best.rank) best = verdict;
  }
  return { ok: false, reason: best.reason };
}

function buildComment(reason, options) {
  const labels = formatLabels(options.readyLabels);
  const requirement = options.requireAssignee
    ? `open, labeled ${labels} by a maintainer, and assigned to you`
    : `open and labeled ${labels} by a maintainer`;
  // Contributors cannot reopen a PR closed by the action, so ask for a new one.
  const nextStep = options.requireAssignee
    ? `To continue: comment on the issue and ask to be assigned. Once the issue is labeled ${labels} ` +
      'and assigned to you, open a new PR with `Fixes #N` in its description.'
    : `To continue: ask on the issue for a maintainer to review it. Once the issue is labeled ${labels}, ` +
      'open a new PR with `Fixes #N` in its description.';

  const lines = [
    COMMENT_MARKER,
    `This PR was closed automatically because **${reason}**.`,
    '',
    'PRs from outside contributors must link an issue in this repository ' +
      `(for example \`Fixes #123\` in the description) that is ${requirement}. ` +
      'This is not a judgment on your contribution.',
    '',
    nextStep,
  ];
  if (options.contributingUrl) {
    lines.push('', `See the [contributing guidelines](${options.contributingUrl}) for details.`);
  }
  return lines.join('\n');
}

function normalizeGraphqlIssue(node) {
  return {
    number: node.number,
    state: String(node.state).toLowerCase(),
    labels: (node.labels?.nodes || []).map((label) => label.name),
    assignees: (node.assignees?.nodes || []).map((user) => user.login),
  };
}

function normalizeRestIssue(data) {
  return {
    number: data.number,
    state: String(data.state).toLowerCase(),
    labels: (data.labels || []).map((label) => (typeof label === 'string' ? label : label.name)),
    assignees: (data.assignees || []).map((user) => user.login),
  };
}

const LINKED_ISSUES_QUERY = `
  query($owner: String!, $repo: String!, $number: Int!) {
    repository(owner: $owner, name: $repo) {
      pullRequest(number: $number) {
        closingIssuesReferences(first: 25) {
          nodes {
            number
            state
            repository { nameWithOwner }
            labels(first: 50) { nodes { name } }
            assignees(first: 25) { nodes { login } }
          }
        }
      }
    }
  }
`;

// The description is read too: GitHub does not link issues for PRs that
// target a non-default branch.
async function findLinkedIssues(github, owner, repo, pr) {
  const repository = `${owner}/${repo}`;
  const issues = new Map();

  const data = await github.graphql(LINKED_ISSUES_QUERY, { owner, repo, number: pr.number });
  const nodes = data?.repository?.pullRequest?.closingIssuesReferences?.nodes || [];
  for (const node of nodes) {
    if (node.repository && node.repository.nameWithOwner.toLowerCase() !== repository.toLowerCase()) continue;
    issues.set(node.number, normalizeGraphqlIssue(node));
  }

  const repositoryApiPath = `/repos/${repository}`.toLowerCase();
  for (const number of parseClosingReferences(pr.body, repository)) {
    if (issues.has(number)) continue;
    try {
      const { data: issue } = await github.rest.issues.get({ owner, repo, issue_number: number });
      if (issue.pull_request) continue; // a PR number, not an issue
      // A transferred issue redirects to its new repository; skip it.
      if (!String(issue.repository_url || '').toLowerCase().endsWith(repositoryApiPath)) continue;
      issues.set(number, normalizeRestIssue(issue));
    } catch (error) {
      if (error.status === 404 || error.status === 410) continue;
      throw error;
    }
  }

  return [...issues.values()];
}

async function hasWriteAccess(github, owner, repo, username) {
  try {
    const { data } = await github.rest.repos.getCollaboratorPermissionLevel({ owner, repo, username });
    return WRITE_ROLES.has(data.role_name) || data.permission === 'admin' || data.permission === 'write';
  } catch (error) {
    if (error.status === 404) return false;
    if (error.status === 403) {
      throw new Error(
        `Could not read @${username}'s permission on ${owner}/${repo} (403). ` +
          'Check that the job token can read repository metadata.',
      );
    }
    throw error;
  }
}

async function closeWithComment(github, owner, repo, number, body) {
  try {
    await github.rest.issues.createComment({ owner, repo, issue_number: number, body });
    await github.rest.pulls.update({ owner, repo, pull_number: number, state: 'closed' });
  } catch (error) {
    if (error.status === 403) {
      throw new Error(
        `Could not comment on or close PR #${number} (403). Run this action on pull_request_target ` +
          "and give the job 'pull-requests: write' permission.",
      );
    }
    throw error;
  }
}

async function handlePullRequest({ github, context, core, options }) {
  const { owner, repo } = context.repo;
  const { action, pull_request: pr, sender } = context.payload;

  if (!pr) return { result: 'skipped', message: 'No pull request in the event payload.' };
  if (action !== 'opened' && action !== 'reopened') {
    return { result: 'skipped', message: `Ignoring pull request action "${action}".` };
  }
  if (pr.state !== 'open') return { result: 'skipped', message: `PR #${pr.number} is not open.` };

  const author = pr.user.login;
  const tag = `PR #${pr.number} by @${author}`;

  if (pr.user.type === 'Bot') return { result: 'exempt', message: `${tag}: author is a bot.` };
  if (options.allowlist.includes(author.toLowerCase())) {
    return { result: 'exempt', message: `${tag}: author is on the allowlist.` };
  }
  if (
    action === 'reopened' &&
    sender &&
    sender.login.toLowerCase() !== author.toLowerCase() &&
    (await hasWriteAccess(github, owner, repo, sender.login))
  ) {
    return { result: 'exempt', message: `${tag}: reopened by maintainer @${sender.login}.` };
  }
  if (await hasWriteAccess(github, owner, repo, author)) {
    return { result: 'exempt', message: `${tag}: author has write access.` };
  }

  const issues = await findLinkedIssues(github, owner, repo, pr);
  core.info(`${tag}: linked issues: ${issues.map((issue) => `#${issue.number}`).join(', ') || 'none'}.`);

  const verdict = decide(issues, author, options);
  if (verdict.ok) {
    return { result: 'passed', message: `${tag}: passed through issue #${verdict.issue}.` };
  }

  await closeWithComment(github, owner, repo, pr.number, buildComment(verdict.reason, options));
  return { result: 'closed', reason: verdict.reason, message: `${tag}: closed because ${verdict.reason}.` };
}

async function handleIssue({ github, context, options }) {
  const { owner, repo } = context.repo;
  const { action, issue, label } = context.payload;

  if (!options.labelNewIssues) return { result: 'skipped', message: 'label-new-issues is off.' };
  if (!issue || issue.pull_request) return { result: 'skipped', message: 'Not an issue.' };
  if (issue.state !== 'open') return { result: 'skipped', message: `Issue #${issue.number} is not open.` };

  const labels = (issue.labels || []).map((item) => (typeof item === 'string' ? item : item.name));
  const ready = isReady({ labels }, options.readyLabels);
  const needsReady = options.needsReadyLabel;
  const hasNeedsReady = labels.some((name) => name.toLowerCase() === needsReady.toLowerCase());

  if (ready && hasNeedsReady) {
    try {
      await github.rest.issues.removeLabel({ owner, repo, issue_number: issue.number, name: needsReady });
    } catch (error) {
      if (error.status !== 404) throw error;
    }
    return { result: 'labeled', message: `Issue #${issue.number}: removed "${needsReady}".` };
  }

  // Only label on (re)open or when ready is removed, so unrelated label
  // changes on old issues do not start labeling them.
  const lostReady =
    action === 'unlabeled' && label && isReady({ labels: [label.name] }, options.readyLabels);
  if (!ready && !hasNeedsReady && (action === 'opened' || action === 'reopened' || lostReady)) {
    await github.rest.issues.addLabels({ owner, repo, issue_number: issue.number, labels: [needsReady] });
    return { result: 'labeled', message: `Issue #${issue.number}: added "${needsReady}".` };
  }

  return { result: 'skipped', message: `Issue #${issue.number}: nothing to change.` };
}

async function run({ github, context, core, options }) {
  let outcome;
  if (context.eventName === 'pull_request_target' || context.eventName === 'pull_request') {
    outcome = await handlePullRequest({ github, context, core, options });
  } else if (context.eventName === 'issues') {
    outcome = await handleIssue({ github, context, core, options });
  } else {
    outcome = { result: 'skipped', message: `Event "${context.eventName}" is not handled.` };
  }

  core.info(outcome.message);
  core.setOutput('result', outcome.result);
  core.setOutput('reason', outcome.reason || '');
  return outcome;
}

module.exports = {
  COMMENT_MARKER,
  buildComment,
  decide,
  parseClosingReferences,
  readOptions,
  run,
};
