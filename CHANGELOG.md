# Changelog

All notable changes to agentlore are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## 0.2.0 (2026-12-04)

### Added

- `agentlore doctor [--json]`: read-only checks of the setup, one line each (ok, warn or fail) with the fix: Node, `.agentlore/` on the base branch, the Claude Code hooks (installed, not turned off, committed) and a real run of the SessionStart hook, the pinned hook version, the local `node_modules/.bin/agentlore`, `gh` and its login, the workflow's compile job, and whether GitHub lets Actions open its pull request (the repository setting, or an `AGENTLORE_TOKEN` secret; "unknown" without admin rights), plus pause and privacy settings and the last background run. Exit 1 on any fail.
- `agentlore hook session-start --read-only`: the same output without recording the pull request notice as shown or syncing the git post-commit hook (what `doctor` runs).

### Changed

- Parallel pull requests that confirm the same rule no longer conflict. When another developer's agent learns an existing rule or decision, promote adds one small file per developer, `.agentlore/confirmations/rules/<rule-id>/<author>.md` (decisions: `confirmations/decisions/<NNNN>/`), with the author's name and the date, instead of editing the rule's `seen` and `authors` lines. A rule's `seen` is its own `seen` plus one for each confirmation by an author it does not list; its authors include the confirmations'. Capture, promote, lint's `duplicate` check and prune read them; rule files that already have `seen` and `authors` keep working unchanged, and the compiled block is the same. Lint checks confirmation files: a symlink, a non-regular file or one over 64 KB (`file`), anything but front matter with `author` and `date` (`schema`), and the `secrets` and `injection` checks, all errors; a folder whose rule or decision does not exist, or a stray file under `confirmations/`, is a warning. `prune --write` deletes a rule's confirmations with it. Two parallel pull requests that add the same new rule or decision (the same title) still conflict on that file.
- Parallel pull requests that each add the next decision number both pass and merge. Lint reports a four-digit decision number shared by two decisions as a warning instead of an error, and `compile --pr` (the workflow's compile job) renumbers the decision that reached the base branch later, by the base branch's first-parent history: it renames the file to the next free number and sets its `id`, in the same pull request as the regenerated files. In a shallow checkout it fetches more history (100, 1,000, then 10,000 commits) until it can tell; otherwise the older `date` decides, and the output says so. References to the old number are not rewritten. `compile --pr --json` has `renumbered`.

### Fixed

- A `"targets"` in `.agentlore/config.json` that is not a list no longer makes every command exit 2 without a message; it counts as no targets, and `doctor` reports it.

## 0.1.1 (2026-12-04)

First release published from CI through npm trusted publishing, with a provenance statement linking the package to its source commit. No changes to the CLI.

## 0.1.0 (2026-12-03)

First release, published on npm as `@samthebuilder/agentlore` (the command it installs is `agentlore`). Team memory for coding agents: what each developer's agent learns becomes a reviewed, shared rule, through draft pull requests to `.agentlore/` and generated blocks in CLAUDE.md, AGENTS.md, Copilot instructions and Cursor and Windsurf rules. Node.js 18 or later, no runtime dependencies, no install scripts.

### Added

- `agentlore init`: sets up `.agentlore/` (config, rules, decisions, a README), merges a SessionStart and a SessionEnd hook into `.claude/settings.json` as a text edit, installs `.github/workflows/agentlore.yml` and compiles. Detects targets from existing files and adds `claude` when the hooks are installed. Says when pull requests will open, how to preview and pause them, and which GitHub setting the workflow needs; warns when `gh` is missing. Idempotent. `--import` turns bullets of an existing CLAUDE.md or AGENTS.md into rules, `--remove-originals` deletes the imported lines, `--no-hooks` and `--no-ci` opt out, `--ci` adds the workflow on a non-GitHub origin. With `@samthebuilder/agentlore` as a devDependency, the hooks run the installed binary first.
- `agentlore capture`: collects learnings from Claude Code memory, Codex memories and local Cursor rules, and optionally from `CLAUDE.local.md`, user-level files and session transcripts (the last two need the team config and the developer's own opt-in). Reads changed files only, with size limits; the first run reads the last 30 days (`capture.backfillDays`). Skips personal and first-person entries, scrubs secrets, emails and home paths, drops any learning with a secret or an email, and skips learnings the team already has (same text, similar words or a near-identical title).
- `agentlore promote`: turns the inbox into a draft pull request that changes only `.agentlore/`, from a temporary worktree, without touching the working tree. One open pull request per developer, at most 15 learnings each (`promote.maxPerPr`). A learning another developer's agent already contributed raises the rule's `seen` count. New decisions are added as `accepted`. The pull request body shows the line agents will read and how to edit it. `--dry-run` and `--verbose` show what would leave the machine. Without `gh`, it pushes the branch and prints a compare URL.
- `agentlore compile`: renders approved rules and accepted decisions into every target, between markers where the file is shared, within a line budget (default 200). `--check` reports out-of-date files; `--check --base <ref>` passes files a pull request leaves unchanged and fails on hand edits; `--pr` regenerates the files after a merge in one pull request on `agentlore/compile`.
- `agentlore hook session-start|session-end|post-commit` and `agentlore background`: the hooks. SessionStart gives Claude Code the fresh team block when the files are behind, notes local instructions that contradict a team rule, and tells the developer once when a background run opened or updated their pull request. SessionEnd starts capture and promote in a detached background run. Hooks never block a session and always exit 0. Optional git post-commit hook (`hooks.gitPostCommit`).
- `agentlore lint [--strict]`: checks files (no symlinks, nothing over 64 KB), schema, size budget, secrets, prompt-injection patterns, leftover `[redacted]` placeholders, conflicts, duplicates, expiry and stale refs. A duplicate decision number names the next free number.
- `agentlore drift`: compares what the local agent loads with the team context.
- `agentlore prune [--write] [--in-place] [--pr] [--issue]`: reports expired, stale and duplicate rules, removes them in place or through a pull request, and keeps a weekly review issue up to date in CI.
- `agentlore status`: inbox, last run, the state of your last agentlore pull request, and why auto-promote is not running.
- `agentlore pause` and `agentlore resume`: stop or restart the background runs for one developer in one repository.
- `agentlore uninstall [--dry-run] [--purge]`: removes the hooks, the workflow, the generated blocks and the post-commit hook.
- Every command takes `--help`, `--json`, `--quiet` and `--cwd`; unknown flags exit 2.
- The GitHub workflow (`check`, `compile` and `review` jobs) and a composite GitHub Action (`action/`) with `check`, `compile` and `review` modes.
- `scripts/e2e.mjs`: an end-to-end test of the whole loop in a sandbox.
