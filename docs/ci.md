# CI: the agentlore workflow and Action

`agentlore init` installs `.github/workflows/agentlore.yml`. It runs agentlore from npm at the version that installed
it, and has three jobs:

| Job | Runs on | Runs | Permissions | Fails when |
|---|---|---|---|---|
| `check` | pull requests that touch `.agentlore/`, a generated file or the workflow | `agentlore lint`, then `agentlore compile --check --base HEAD^1` | read | lint finds an error, or the generated block was edited by hand |
| `compile` | pushes to the default branch that touch those files, and manual runs | `agentlore compile --pr` | `contents: write`, `pull-requests: write` | the branch cannot be pushed, or the pull request cannot be opened |
| `review` | Mondays at 06:23 UTC, and manual runs | `agentlore prune --issue` | `issues: write` | agentlore cannot run; findings go into the issue |

Skip the workflow with `init --no-ci`. init also skips it when `origin` is on GitLab, Bitbucket, Codeberg, Gitea,
Forgejo, SourceHut or Azure DevOps, and says so; `init --ci` adds it anyway (for example when the repository is
mirrored to GitHub). Without an `origin` remote, init adds it.

## The GitHub setting

The `compile` job opens a pull request. GitHub lets a workflow do that only after one of these:

- **Allow it for the default token.** In the repository, open Settings > Actions > General, and under Workflow
  permissions turn on "Allow GitHub Actions to create and approve pull requests". If the option is greyed out, an
  organization owner has to allow it first.
- **Or add a token.** Create a fine-grained personal access token (or a GitHub App token) for this repository with
  read and write access to contents and pull requests, and save it as the repository secret `AGENTLORE_TOKEN`. The
  workflow uses it instead of the default token for checkout, push and `gh`.

Use the token if your branch rules require status checks. Pull requests opened with the default `GITHUB_TOKEN` start no
workflows, so their required checks never report and the pull request cannot merge without an override.

Without either, `compile --pr` still pushes the branch `agentlore/compile`, then fails with the error from GitHub and
this hint. You can open the pull request from that branch by hand.

`agentlore doctor` checks this for you (the `actions-pr` check): it reads the setting with `gh` when you have admin
rights on the repository, and looks for an `AGENTLORE_TOKEN` secret by name. See [doctor](doctor.md).

## How the check works

Pull requests from agentlore, and edits reviewers make to them, change only `.agentlore/`. The generated blocks in
CLAUDE.md, AGENTS.md and the other files stay behind until the `compile` job regenerates them after the merge. So the
check compares each generated file with the pull request's base (`HEAD^1` of the merge commit GitHub checks out, which
is why the checkout uses `fetch-depth: 2`):

- a generated file that the pull request leaves as it is on the base passes, even when it is behind `.agentlore/`;
- a generated block that differs from both the base and a fresh compile fails: it was edited by hand, or compiled
  from an older `.agentlore/`. Change `.agentlore/` instead, or run `agentlore compile` and commit the result.

Lint runs without `--strict`: warnings (conflicting or duplicate rules, expired rules, missing `refs`, leftover
`[redacted]` placeholders, a decision number another pull request merged first) appear in the log without failing
the check. Lint is a pattern check; see
[lint.md](lint.md) for what it catches and what it can miss.

## The compile job

After a merge to the default branch, `agentlore compile --pr`:

1. fetches the default branch and compiles it in a temporary worktree;
2. when a generated file changed, commits only the generated files on the branch `agentlore/compile`, rebuilt from the
   default branch each time and pushed with `--force-with-lease`. When two pull requests open at the same time each
   added the same decision number, it also gives the decision that reached the default branch later the next free
   number, in the same commit ([compile.md](compile.md#decisions-with-the-same-number));
3. opens one pull request from that branch, or updates the one that is open;
4. when the files on the default branch are current again (for example after that pull request merged), closes the
   pull request if one is still open.

It never pushes to the default branch, so branch protection stays on. Runs are serialized (concurrency group
`agentlore-compile`). Pushes from `agentlore/**` branches do not start it. Commits are made as `github-actions[bot]`.
The pull request says to merge it as it is: to change a rule, edit `.agentlore/` in another pull request.

Until it merges, Claude Code sessions on an up-to-date checkout get the merged rules from the SessionStart hook. Other
agents read the files on disk, so they see the change after the merge.

On another git host, run `agentlore compile` after merges and commit the result, or run `agentlore compile --pr` in
your own CI with a token that can push; it pushes the branch and prints a compare URL, and you open the pull request.

## The workflow init installs

This is the file for agentlore 0.1.0. init writes it with the version that runs it. Running init again only moves the
`@samthebuilder/agentlore@<version>` pins forward; your other edits stay.

```yaml
# Installed by agentlore init. Checks the team context on pull requests, keeps
# the generated instruction files (CLAUDE.md, AGENTS.md...) up to date after
# merges, and opens or updates one review issue a week. Running agentlore init
# again only moves the @samthebuilder/agentlore@<version> pins forward; your
# other edits stay.
name: agentlore

on:
  pull_request:
    paths:
      - '.agentlore/**'
      - 'CLAUDE.md'
      - 'AGENTS.md'
      - '.cursor/rules/agentlore*.mdc'
      - '.github/copilot-instructions.md'
      - '.windsurf/rules/agentlore.md'
      - '.github/workflows/agentlore.yml'
  push:
    branches-ignore:
      - 'agentlore/**'
    paths:
      - '.agentlore/**'
      - 'CLAUDE.md'
      - 'AGENTS.md'
      - '.cursor/rules/agentlore*.mdc'
      - '.github/copilot-instructions.md'
      - '.windsurf/rules/agentlore.md'
      - '.github/workflows/agentlore.yml'
  schedule:
    - cron: '23 6 * * 1'
  workflow_dispatch:

permissions:
  contents: read

jobs:
  # Pull requests change .agentlore/ only, never the generated files. The check
  # fails only when the block between the agentlore markers was edited by hand;
  # a file this pull request leaves as it is on the base branch passes, because
  # the compile job regenerates it after the merge.
  check:
    if: github.event_name == 'pull_request'
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          fetch-depth: 2 # the merge commit and its base (HEAD^1)
          persist-credentials: false
      - uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0
        with:
          node-version: 22
          package-manager-cache: false
      - run: npx -y @samthebuilder/agentlore@0.1.0 lint
      - run: npx -y @samthebuilder/agentlore@0.1.0 compile --check --base HEAD^1

  # After a merge to the default branch: regenerate the instruction files and
  # open or update ONE pull request (branch agentlore/compile) holding only
  # them; it is closed again once they are current. Nothing is pushed to the
  # default branch, so branch protection stays on. Pull requests opened with
  # the default token start no workflows: if your branch rules require checks,
  # add an AGENTLORE_TOKEN secret (a fine-grained token with contents and pull
  # requests write). With the default token, allow "GitHub Actions to create
  # and approve pull requests" under Settings > Actions > General.
  compile:
    if: github.event_name == 'workflow_dispatch' || (github.event_name == 'push' && github.ref_name == github.event.repository.default_branch)
    runs-on: ubuntu-latest
    timeout-minutes: 10
    permissions:
      contents: write
      pull-requests: write
    concurrency:
      group: agentlore-compile
      cancel-in-progress: false
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          token: ${{ secrets.AGENTLORE_TOKEN || github.token }}
      - uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0
        with:
          node-version: 22
          package-manager-cache: false
      - run: npx -y @samthebuilder/agentlore@0.1.0 compile --pr
        env:
          GH_TOKEN: ${{ secrets.AGENTLORE_TOKEN || github.token }}
          GIT_AUTHOR_NAME: github-actions[bot]
          GIT_AUTHOR_EMAIL: 41898282+github-actions[bot]@users.noreply.github.com
          GIT_COMMITTER_NAME: github-actions[bot]
          GIT_COMMITTER_EMAIL: 41898282+github-actions[bot]@users.noreply.github.com

  review:
    if: github.event_name == 'schedule' || github.event_name == 'workflow_dispatch'
    runs-on: ubuntu-latest
    timeout-minutes: 10
    permissions:
      contents: read
      issues: write
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0
        with:
          node-version: 22
          package-manager-cache: false
      - run: npx -y @samthebuilder/agentlore@0.1.0 prune --issue
        env:
          GH_TOKEN: ${{ github.token }}
```

Notes:

- **Permissions.** The workflow defaults to `contents: read`. The `check` job has no secrets and uses `pull_request`,
  not `pull_request_target`, so pull requests from forks run with a read-only token. Only the `compile` job can push
  and open pull requests, and only the `review` job can write issues.
- **Pinning.** `actions/checkout` and `actions/setup-node` are pinned to full commit SHAs, and agentlore to an exact
  version. `npx -y` downloads that version from npm on each run.
- **Required checks.** A workflow with a `paths` filter does not run on pull requests that touch none of those paths,
  so a required check would stay pending. If you make `check` required, remove the `paths` filter under
  `pull_request`; the check takes a few seconds.
- **Self-hosted runners** need git, Node.js 18 or later, and the GitHub CLI for `compile` and `review`.
- **CODEOWNERS.** CI checks that rules are well formed and match no known injection or secret pattern; it does not
  decide whether they are right. Add `.agentlore/`, `.claude/settings.json` and `.github/workflows/` to CODEOWNERS so
  the right people approve.

## The GitHub Action

[`action/action.yml`](../action/action.yml) is a composite action with the same three modes. It sets up Node.js and
runs `bin/agentlore.js` from the action's own checkout, so it installs nothing from npm. Use it instead of the `npx`
lines if you prefer to pin agentlore by commit:

```yaml
- uses: samuelsramko/agentlore/action@<commit SHA> # v0.1.0
  with:
    mode: check
```

| Input | Default | Description |
|---|---|---|
| `mode` | `check` | `check`: `lint`, then `compile --check --base` with the pull request's base commit (fetched when the checkout is too shallow; without it the check is strict and warns). `compile`: `compile --pr`; needs `contents: write`, `pull-requests: write` and a checkout that keeps its credentials. `review`: `prune --issue`; needs `issues: write`. |
| `token` | `github.token` | Token for `gh` in `compile` mode. Pass `secrets.AGENTLORE_TOKEN` if your branch rules require checks. |
| `node-version` | `20` | Node.js version used to run agentlore (18 or later). |
| `working-directory` | `.` | Where to run agentlore. agentlore walks up to the repository root, so set this only when the repository is checked out into a subdirectory. |

`gh api repos/samuelsramko/agentlore/commits/v0.1.0 --jq .sha` prints the commit of a release.

## Running the same checks locally

```sh
npx @samthebuilder/agentlore lint
npx @samthebuilder/agentlore compile --check
```

`agentlore lint --strict` also fails on warnings. Locally, `compile --check` without `--base` is strict: right after you
pull a merge it reports the generated files as out of date until the `compile` job's pull request merges. Both commands
accept `--json`.

## This repository's CI

[`.github/workflows/ci.yml`](../.github/workflows/ci.yml) runs on every pull request and on pushes to `main`, with a
read-only token and actions pinned to commit SHAs:

- **test (18), test (20), test (22):** `node --test` on each supported Node.js version.
- **e2e:** `node scripts/e2e.mjs`, which drives the real CLI through the whole loop in a temporary sandbox: `init` in a
  repository with an existing CLAUDE.md, a synthetic Claude Code memory, `capture`, `promote` against a local bare
  `origin` with a fake `gh`, a merge, the pull request check, `compile --pr` and a merge of its pull request,
  `compile --check`, `lint` (including a rule that must fail for prompt injection), `drift --json`, and the hooks,
  where `hook session-end` must return in under 500 ms. Then two more developers open pull requests at the same time
  that each add the same decision number and confirm the same rule: both must pass the check on their merge results
  and merge, and after `compile --pr` main must have unique decision ids and both confirmations. HOME, AGENTLORE_HOME, CLAUDE_CONFIG_DIR, CODEX_HOME and
  GIT_CONFIG_GLOBAL all point into the sandbox, so it never reads your real configuration or touches the network. Run
  it locally with `node scripts/e2e.mjs`; add `--keep` to keep the sandbox for inspection.
