# Changelog

All notable changes to teamctx are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## 0.1.0 (unreleased)

First release.

### Added

- `teamctx init`: sets up `.teamctx/` (config, rules, decisions), merges SessionStart and SessionEnd hooks into `.claude/settings.json`, installs `.github/workflows/teamctx.yml` and compiles. Detects targets from existing files. Idempotent. `--import` turns bullets from an existing CLAUDE.md or AGENTS.md into rules; `--no-hooks` and `--no-ci` opt out.
- `teamctx compile [--check]`: renders approved rules and accepted decisions into CLAUDE.md, AGENTS.md, `.cursor/rules/`, `.github/copilot-instructions.md` and `.windsurf/rules/`, between markers where the file is shared. Enforces a line budget (default 200).
- `teamctx capture`: collects learnings from Claude Code memory, `CLAUDE.local.md`, Codex memories and local Cursor rules, and optionally from transcripts through the local `claude` CLI. Reads changed files only, skips personal entries, drops what the team already has, and scrubs secrets, emails and home paths.
- `teamctx promote [--dry-run]`: turns the inbox into a branch and a draft pull request from a temporary worktree, without touching the working tree. Matching rules get their `seen` count and authors updated instead of being duplicated.
- `teamctx hook session-start|session-end|post-commit` and `teamctx background`: the hooks that run capture and promote in the background. They never block a session and always exit 0.
- `teamctx lint [--strict]`: checks schema, size budget, secrets, prompt injection, conflicts, duplicates, expiry and stale refs.
- `teamctx drift`: compares what the local agent loads with the team context.
- `teamctx prune [--write] [--issue]`: reports expired, stale and duplicate rules; removes them through a pull request; keeps a weekly review issue up to date in CI.
- `teamctx status`: inbox, last background run and open teamctx pull requests.
- GitHub Action (`action/`) with `check` and `review` modes.
- `scripts/e2e.mjs`: an end-to-end test of the whole lifecycle in a sandbox.
