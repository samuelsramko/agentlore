# CI: the agentlore GitHub Action

The action in [`action/`](../action/action.yml) runs agentlore in GitHub Actions. It is a composite action: it sets up Node.js and runs `bin/agentlore.js` from the action's own checkout, so it installs nothing from npm.

## Modes

| `mode` | Runs | Use it on | Fails when |
|---|---|---|---|
| `check` (default) | `agentlore lint`, then `agentlore compile --check` | pull requests | lint finds an error (schema, size budget, secrets, prompt injection), or a compiled file does not match `.agentlore/` |
| `review` | `agentlore prune --issue` | a weekly schedule | agentlore cannot run; findings go into the issue instead |

In `check` mode, `compile --check` runs even when lint failed, so one run reports both problems. Lint runs without `--strict`: warnings (conflicting or duplicate rules, expired rules, missing `refs`) appear in the log without failing the check.

In `review` mode, `prune --issue` opens or updates one issue titled "agentlore: weekly context review" with expired rules, stale refs, duplicates, superseded decisions that are still referenced, and old rules seen by only one developer. It uses the GitHub CLI, which GitHub-hosted runners include, with the job's `GITHUB_TOKEN`.

## Inputs

| Input | Default | Description |
|---|---|---|
| `mode` | `check` | `check` or `review` |
| `node-version` | `20` | Node.js version used to run agentlore (18 or later) |
| `working-directory` | `.` | Where to run agentlore. agentlore walks up to the repository root, so set this only when the repository is checked out into a subdirectory (`actions/checkout` with `path:`) |

## The workflow `init` installs

`agentlore init` writes `.github/workflows/agentlore.yml`, a workflow like this one. Skip it with `init --no-ci`.

```yaml
name: agentlore

on:
  pull_request:
    paths:
      - ".agentlore/**"
      - "CLAUDE.md"
      - "AGENTS.md"
      - ".cursor/rules/**"
      - ".github/copilot-instructions.md"
      - ".windsurf/rules/**"
  schedule:
    - cron: "0 7 * * 1" # Mondays, 07:00 UTC
  workflow_dispatch:

permissions:
  contents: read

jobs:
  check:
    if: github.event_name == 'pull_request'
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - uses: samuelsramko/agentlore/action@v0.1.0
        with:
          mode: check

  review:
    if: github.event_name != 'pull_request'
    runs-on: ubuntu-latest
    permissions:
      contents: read
      issues: write
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - uses: samuelsramko/agentlore/action@v0.1.0
        with:
          mode: review
```

Notes:

- **Permissions.** The check job only reads. Only the review job can write issues. Neither job needs secrets, and the workflow uses `pull_request`, not `pull_request_target`, so pull requests from forks run with a read-only token.
- **Pin by commit.** For supply-chain safety, replace `@v0.1.0` with the commit SHA of that release and keep the tag in a comment, as this repository does for its own actions. `gh api repos/samuelsramko/agentlore/commits/v0.1.0 --jq .sha` prints it.
- **Required checks.** A workflow with a `paths` filter does not run on pull requests that touch none of those paths, so a required check would stay pending. If you make `check` required in branch protection, remove the `paths` filter; the check takes a few seconds.
- **Self-hosted runners** need git and, for `review`, the GitHub CLI.
- **CODEOWNERS.** CI checks that rules are well formed and safe-looking; it does not decide whether they are right. Add `.agentlore/` (and `.claude/settings.json`) to CODEOWNERS so the right people approve.

## Running the same checks locally

```sh
npx agentlore lint
npx agentlore compile --check
```

`agentlore lint --strict` also fails on warnings. Both commands accept `--json`.

## This repository's CI

[`.github/workflows/ci.yml`](../.github/workflows/ci.yml) runs on every pull request and on pushes to `main`, with a read-only token and actions pinned to commit SHAs:

- **test (18), test (20), test (22):** `node --test` on each supported Node.js version.
- **e2e:** `node scripts/e2e.mjs`, which drives the real CLI through the whole lifecycle in a temporary sandbox: `init` in a repository with an existing CLAUDE.md, a synthetic Claude Code memory, `capture`, `promote` against a local bare `origin` with a fake `gh`, a merge, `compile --check`, `lint` (including a rule that must fail for prompt injection), `drift --json`, and the hooks, where `hook session-end` must return in under 500 ms. HOME, AGENTLORE_HOME, CLAUDE_CONFIG_DIR, CODEX_HOME and GIT_CONFIG_GLOBAL all point into the sandbox, so it never reads your real configuration or touches the network. Run it locally with `node scripts/e2e.mjs`; add `--keep` to keep the sandbox for inspection.
