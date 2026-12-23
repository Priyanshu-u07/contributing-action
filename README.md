# MetaCall Contributing Action

A GitHub Action that enforces the MetaCall contribution process: **open an issue first, get it approved, then open a pull request.**

A pull request from an outside contributor is accepted only if it links an issue in the same repository that is:

1. open,
2. labeled `ready` (or another label you configure) by a maintainer, and
3. optionally, assigned to the PR author.

If none of the linked issues meets all of these, the action leaves one comment that names the failed check and links your contribution rules, then closes the pull request.

Proposal and discussion: [metacall/core#1020](https://github.com/metacall/core/issues/1020).

## Usage

Add `.github/workflows/contributing.yml` to the repository:

```yaml
name: Contributing

on:
  pull_request_target:
    types: [opened, reopened]

permissions: {}

jobs:
  contributing:
    runs-on: ubuntu-latest
    permissions:
      pull-requests: write
      issues: read
    steps:
      - uses: metacall/contributing-action@<commit-sha> # v0.1.0
        with:
          ready-labels: ready
          require-assignee: true
          contributing-url: https://github.com/metacall/core/blob/develop/.github/CONTRIBUTING.md#pull-request-admission
```

Replace `<commit-sha>` with the full commit hash of the release you want, and keep the version in the comment. A change in this repository reaches your repository only when you update the hash. Dependabot can propose these updates.

Then:

1. Create the `ready` label in the repository.
2. Allow `pull_request_target` for this workflow. Since December 2, 2026, GitHub blocks `pull_request_target` by default in public repositories, and the workflow fails to start until a repository or organization policy allows it. See GitHub's [changelog entry](https://github.blog/changelog/2026-11-02-pull_request_target-blocked-by-default-december-2) and [Control workflow execution](https://docs.github.com/actions/how-tos/administer/control-workflow-execution) for details.

   To add a repository policy, open the repository's **Settings**, then **Actions**, **Policies** and **New policy**:

   - **Policy Name**: any name, for example `Allow contributing workflow`.
   - **Enforcement status**: Active.
   - **Target workflows**: add a path target for `.github/workflows/contributing.yml`, so the policy covers only this workflow.
   - **Restrict events**: checked, with `pull_request_target` as the only allowed event. Also add `issues` if you use `label-new-issues`.
   - **Restrict actors** and **Require lockfile**: unchecked.

   ![The New actions policy form filled in for the contributing workflow](docs/actions-policy.png)

## How a pull request is checked

The action runs when a pull request is **opened** or **reopened**. Pushing new commits does not run it again.

| Situation | Result |
| --- | --- |
| Author is a bot, such as Dependabot | Skipped |
| Author is in `allowlist` | Skipped |
| Author has write, maintain or admin access | Skipped |
| A user with write access reopened the PR | Skipped, so a maintainer can keep a PR open |
| A linked issue is open, ready and (if required) assigned to the author | Passes |
| Anything else, including draft PRs | Commented on and closed |

Linked issues come from GitHub's own pull-request-to-issue links and from closing keywords in the PR description (`Fixes #12`, `Closes #12`, `Resolves #12`, `metacall/core#12` or the issue URL). The description matters for PRs that target a branch other than the default branch, where GitHub does not create the link. References to other repositories, references without a closing keyword (`Related to #12`) and keywords inside `<!-- -->` comments do not count.

When several linked issues fail, the comment shows the reason that is closest to passing. The order is closed, then not ready, then not assigned.

Contributors cannot reopen a pull request the action closed, and editing its description does not run the check again. The comment asks them to open a new pull request that links the issue. A maintainer can still reopen it.

## Inputs

| Input | Default | Description |
| --- | --- | --- |
| `github-token` | `${{ github.token }}` | Token used to read issues and to comment on and close pull requests. |
| `ready-labels` | `ready` | Comma-separated labels that mark an approved issue. One is enough, for example `ready, good first issue`. |
| `require-assignee` | `false` | Also require the PR author to be assigned to the linked issue. |
| `contributing-url` | empty | Link to the contribution rules, shown in the closing comment. Omitted when empty. |
| `allowlist` | empty | Comma- or newline-separated usernames that skip the check, for trusted contributors without write access. |
| `label-new-issues` | `false` | Label issues that are not ready with `needs-ready-label` (see below). |
| `needs-ready-label` | `needs-ready` | Label used by `label-new-issues`. |

## Outputs

| Output | Description |
| --- | --- |
| `result` | `passed`, `exempt`, `closed`, `labeled` or `skipped`. |
| `reason` | Why the pull request was closed, when `result` is `closed`. |

## Optional: label issues that are not ready

With `label-new-issues: true`, new or reopened issues without a ready label get `needs-ready`, so contributors browsing the issue list can see that an issue is not approved yet. The label is removed when a ready label is added, and added back if the ready label is removed. Existing issues are not labeled until one of those events happens to them.

This needs the `issues` trigger and write access to issues:

```yaml
on:
  pull_request_target:
    types: [opened, reopened]
  issues:
    types: [opened, reopened, labeled, unlabeled]

permissions: {}

jobs:
  contributing:
    runs-on: ubuntu-latest
    permissions:
      pull-requests: write
      issues: write
    steps:
      - uses: metacall/contributing-action@<commit-sha> # v0.1.0
        with:
          require-assignee: true
          label-new-issues: true
```

GitHub creates the `needs-ready` label the first time it is added, if it does not exist yet.

## Security

The action is meant for `pull_request_target`, which runs with a token that can write to the repository even for pull requests from forks. It never checks out or runs code from the pull request: it only reads the pull request's metadata, the linked issues and the author's permission through the GitHub API. Keep it that way: do not add an `actions/checkout` of the pull request's head to the calling workflow.

Its only dependency, `actions/github-script`, is pinned to a full commit hash.

## Development

The logic is in [`src/gate.js`](src/gate.js) and has no dependencies. Unit tests use Node's built-in test runner and a fake GitHub client:

```sh
node --test
```

Node.js 20 or later is required.

## License

[Apache License 2.0](LICENSE)
