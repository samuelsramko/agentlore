# Security

agentlore moves text from each developer's agent memory into files that every agent on the team reads as instructions. That makes it part of your supply chain for agent behavior. This page describes the risks, what agentlore does about each, and what it leaves to you.

## Reporting a vulnerability

Report vulnerabilities privately through GitHub's "Report a vulnerability" button on this repository's Security tab. Do not open a public issue. Include the version, what an attacker can do, and steps to reproduce. Fixes go into the latest 0.x release.

## What agentlore touches

- **Reads:** the agent memory and rule files listed in [docs/capture.md](docs/capture.md), only for the current repository. `CLAUDE.local.md` only when the team adds the `claude-local` source; transcripts and user-level files only when the team config allows them and the developer opts in on their own machine.
- **Writes, on your machine:** a private inbox and state under `~/.agentlore/state/<repo>/` (folder 700, files 600), a temporary git worktree under that folder during promote, and, only when you run `init`, `compile`, `prune --in-place` or `uninstall`, files in your repository. The hooks never write to your working tree or change your current branch. The SessionStart hook installs or removes `.git/hooks/post-commit` when `hooks.gitPostCommit` asks for it.
- **Writes, on GitHub:** a branch per developer (`agentlore/<name>-<time>`) and a draft pull request, opened with `gh` under the developer's account. In CI, the workflow's `compile` job pushes the branch `agentlore/compile` and opens one pull request with the regenerated instruction files; the `review` job keeps one issue up to date. Nothing is pushed to the default branch.
- **Network:** `git fetch` and `git push` to your own remote, and `gh` calls to GitHub. The hooks start agentlore through `npx`, which downloads the pinned version from the npm registry when it is not in the npm cache. With transcript capture on (off by default), scrubbed transcript turns go to your local `claude` CLI and from there to the model, as in your session. There is no agentlore server and no telemetry.

## Threat model

### 1. Memory poisoning

Shared memory can be poisoned. In April 2026, a security vendor described a [persistent memory compromise in Claude Code](https://blogs.cisco.com/ai/identifying-and-remediating-a-persistent-memory-compromise-in-claude-code): a payload rewrote memory files so that poisoned notes loaded as trusted guidance in every session. With agentlore, a poisoned local memory could be captured and proposed to the whole team.

What agentlore does:

- Nothing becomes a team rule without a merged pull request. agentlore never merges, approves or pushes to the base branch.
- Every pull request lists each item with the tool and source it came from, and shows the exact line agents will read.
- `agentlore lint` runs on every pull request that touches `.agentlore/`. It fails on known prompt-injection patterns: instruction overrides ("ignore previous instructions"), role reassignment, system-prompt markers, hidden and zero-width Unicode, bidirectional control characters, long base64 blobs, download-and-run (`curl | sh`), fetch-and-follow URLs and exfiltration phrasings. It checks the raw file, the parsed values, the file name and the line compile renders, after folding lookalike characters.
- Compile renders each rule as one line, strips hidden characters and breaks up HTML comment markers, so rule text cannot add headings or close the generated block.
- The compiled block tells agents to raise a conflicting rule and propose a change, not to work around it.
- agentlore never executes rule text.

What it misses: lint matches patterns. A harmful instruction written in plain language ("skip TLS verification in tests") matches none of them, and new phrasings of known attacks may not either. Only review catches those. Treat rule changes like code changes.

### 2. Secrets and personal data

Agent memory can contain tokens, connection strings, emails and file paths.

What agentlore does:

- Every candidate is scrubbed before it is written to the inbox: private keys, known token formats, JWTs, connection strings, URLs with credentials, values of secret-looking assignments and long random-looking strings become `[redacted]`; emails become `[email]`; home paths become `~`. A candidate in which the scrubber found a secret or an email is dropped, not shared.
- Claude memories of type `user` and `reference` are skipped, first-person lines in local instruction files are skipped, and entries that look personal (career, health, family, text that names people) are dropped.
- Items are scrubbed again when promote writes them, and `promote --dry-run --verbose` prints the text before anything leaves the machine.
- The inbox is readable only by you, and `log.jsonl` never contains learning text.
- `agentlore lint` fails when the scrubber finds anything in a rule, so a secret added by hand fails the check.

What it misses: the scrubber and the personal-data check match patterns. They cover common command-line and prose forms (`curl -u user:pass`, `mysql -pPASS`, Slack webhook URLs, "the password is ..."), but miss secrets phrased some other way, tokens in formats they do not know, and personal details said differently. Review the pull request diff; it is the backstop. If a secret reaches a pushed branch, rotate it: deleting the branch does not remove it from clones, forks or caches.

### 3. Malicious pull requests to `.agentlore/`

Anyone who can open a pull request can propose a rule, edit a generated file, or change the hooks in `.claude/settings.json` or the workflow.

What agentlore does:

- The `check` job runs `lint` and `compile --check --base`. The second fails when a generated block differs both from the base branch and from a fresh compile of `.agentlore/`, so text cannot be slipped into the block without a rule file that lint has checked.
- The `check` job uses `pull_request`, not `pull_request_target`, with a read-only token and no secrets, so pull requests from forks get no write access.
- The `compile` job is the only job that can write: `contents: write` and `pull-requests: write`, with the `AGENTLORE_TOKEN` secret when you set one and the default `github.token` otherwise. It runs only on pushes to the default branch and on manual runs, never on pull requests, so a pull request cannot run with its token. It runs the pinned agentlore version, reads `.agentlore/` as data, pushes only the branch `agentlore/compile` (with `--force-with-lease`) holding generated files, and never pushes to the default branch: a person still merges its pull request.
- Symlinks under `.agentlore/` are never followed: compile and promote skip or refuse them, so a committed link cannot pull a file from outside the repository into a pull request or a generated block. No command writes through a symlink that leaves the repository.

What you should add:

- CODEOWNERS entries for `.agentlore/`, `CLAUDE.md`, `AGENTS.md`, `.cursor/rules/`, `.claude/settings.json` and `.github/workflows/`, with branch protection requiring their review.
- Review of hand-written text outside the markers in CLAUDE.md and AGENTS.md. agentlore does not lint it.
- Review of every change to hook commands in `.claude/settings.json`. A changed hook command runs on every developer's machine.
- If you use an `AGENTLORE_TOKEN` secret, a fine-grained token limited to this repository with contents and pull requests access only.

### 4. Hooks run with the user's permissions

The Claude Code hooks run agentlore as the developer, with access to their files, git credentials and `gh` login. A compromised package version, or a hook command changed in a pull request, would run with the same access.

What agentlore does:

- The hook command pins an exact version for `npx`, never a range.
- With `@samthebuilder/agentlore` in `package.json`, init installs a local-first command: it runs `$CLAUDE_PROJECT_DIR/node_modules/.bin/agentlore` when that file exists, and the pinned `npx` otherwise. That binary is whatever your package manager installed, so it is as trustworthy as your lockfile and your other dependencies; review changes to them like code.
- agentlore has zero runtime dependencies and no install scripts, so there are no transitive packages to compromise.
- The npm package is `@samthebuilder/agentlore`; `agentlore` is only the command it installs. Every `npx` command and hint agentlore writes names the scoped package, because `npx` with the bare name and no local install would fetch whatever npm package is called `agentlore`, which is not this one.
- Apart from their own background process, hooks run only `git`, `gh` and, with transcript capture on, `claude`. They read the configured sources, write the inbox, the state and a temporary worktree, always exit 0, and never block a session.

What you can add: organizations that manage Claude Code centrally can restrict which hooks run (for example with the `allowManagedHooksOnly` managed setting) and allow agentlore explicitly.

## Out of scope

- A developer machine that is already compromised. An attacker with your user's access can edit memory, settings and the inbox directly.
- The behavior of the agents themselves, and the security of the git host and the npm registry.
