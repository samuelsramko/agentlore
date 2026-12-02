# Changelog

All notable changes to agentlore are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## 0.1.0 (unreleased)

First release.

### Added

- `agentlore init`: sets up `.agentlore/` (config, rules, decisions), merges SessionStart and SessionEnd hooks into `.claude/settings.json`, installs `.github/workflows/agentlore.yml` and compiles. Detects targets from existing files. Idempotent. `--import` turns bullets from an existing CLAUDE.md or AGENTS.md into rules; `--no-hooks` and `--no-ci` opt out.
- `agentlore compile [--check]`: renders approved rules and accepted decisions into CLAUDE.md, AGENTS.md, `.cursor/rules/`, `.github/copilot-instructions.md` and `.windsurf/rules/`, between markers where the file is shared. Enforces a line budget (default 200).
- `agentlore capture`: collects learnings from Claude Code memory, `CLAUDE.local.md`, Codex memories and local Cursor rules, and optionally from transcripts through the local `claude` CLI. Reads changed files only, skips personal entries, drops what the team already has, and scrubs secrets, emails and home paths.
- `agentlore promote [--dry-run]`: turns the inbox into a branch and a draft pull request from a temporary worktree, without touching the working tree. Matching rules get their `seen` count and authors updated instead of being duplicated.
- `agentlore hook session-start|session-end|post-commit` and `agentlore background`: the hooks that run capture and promote in the background. They never block a session and always exit 0.
- `agentlore lint [--strict]`: checks schema, size budget, secrets, prompt injection, conflicts, duplicates, expiry and stale refs.
- `agentlore drift`: compares what the local agent loads with the team context.
- `agentlore prune [--write] [--issue]`: reports expired, stale and duplicate rules; removes them through a pull request; keeps a weekly review issue up to date in CI.
- `agentlore status`: inbox, last background run and open agentlore pull requests.
- GitHub Action (`action/`) with `check` and `review` modes.
- `scripts/e2e.mjs`: an end-to-end test of the whole lifecycle in a sandbox.
