# Security

agentlore moves text from each developer's agent memory into files that every agent on the team reads as instructions. That makes it part of your supply chain for agent behavior. This page describes what agentlore protects against, how, and what it leaves to you.

## Reporting a vulnerability

Report vulnerabilities privately through GitHub's "Report a vulnerability" button on this repository's Security tab. Do not open a public issue. Include the version, what an attacker can do, and steps to reproduce. Fixes go into the latest 0.x release.

## What agentlore touches

- **Reads:** the agent memory and rule files listed in the README under "Where learnings come from", only for the current repository, and user-level files only with `capture.includeUserLevel`.
- **Writes, on your machine:** a private inbox and state under `~/.agentlore/state/<repo>/` (folder 700, files 600), the compiled files in your repository, and a temporary git worktree during promote. The only hook that writes in your repository is SessionStart, and only to recompile generated files that are out of date with `.agentlore/`. No hook changes your current branch.
- **Network:** `git fetch` and `git push` to your own remote, and `gh` to open or update the pull request. The hooks start agentlore through `npx`, which downloads the pinned version from the npm registry once and then uses its cache. With `capture.transcripts` on (off by default), transcripts go to your local `claude` CLI and from there to the model, as in your session. There is no agentlore server and no telemetry.

## Threat model

### 1. Memory poisoning

Shared memory can be poisoned. In April 2026, Cisco described a [persistent memory compromise in Claude Code](https://blogs.cisco.com/ai/identifying-and-remediating-a-persistent-memory-compromise-in-claude-code): a payload rewrote memory files so that poisoned notes loaded as trusted guidance in every session. With agentlore, a poisoned local memory could be captured and proposed to the whole team.

Mitigations:

- Nothing becomes a team rule without a merged pull request. agentlore never merges, approves or pushes to the base branch.
- Every pull request lists each item with the tool and source it came from, so reviewers can see where a rule originated.
- `agentlore lint` fails on prompt-injection patterns: "ignore (all|previous) instructions", hidden and zero-width Unicode, bidirectional control characters, long base64 blobs, instructions to fetch and run URLs, and `curl | sh`. The CI check runs it on every pull request that touches `.agentlore/`.
- The compiled block tells agents to raise a conflicting rule and propose a change, not to work around it.
- agentlore never executes rule text.

Residual risk: a harmful instruction written in plain language ("skip TLS verification in tests") matches no pattern. Only review catches it. Treat rule changes like code changes.

### 2. Secrets and personal data

Agent memory can contain tokens, connection strings, emails and file paths.

Mitigations:

- Every candidate is scrubbed before it is written to the inbox: private keys, known token formats, JWTs, connection strings, URLs with credentials, `password=`-style assignments and high-entropy strings become `[redacted]`; emails become `[email]`; home paths become `~`. Candidates that are mostly redacted are dropped.
- Claude memories of type `user` and `reference` are skipped.
- The inbox is readable only by you, and `log.jsonl` never contains learning text.
- `agentlore lint` fails when the scrubber finds anything in a rule, so a secret added by hand fails CI.

Residual risk: scrubbing matches patterns and can miss secrets in unusual formats. Review the pull request diff. If a secret reaches a pushed branch, rotate it: deleting the branch does not remove it from clones, forks or caches.

### 3. Malicious pull requests to `.agentlore/`

Anyone who can open a pull request can propose a rule, edit a compiled file, or change the hooks in `.claude/settings.json`.

Mitigations:

- The CI check runs `lint` and `compile --check`. The second fails when a compiled block does not match `.agentlore/`, so text cannot be slipped into the generated block without a matching rule file that lint has checked.
- The workflow uses `pull_request`, not `pull_request_target`. The check job has a read-only token and no secrets.

What you should add:

- CODEOWNERS entries for `.agentlore/`, `CLAUDE.md`, `AGENTS.md`, `.cursor/rules/`, `.claude/settings.json` and `.github/workflows/`, with branch protection requiring their review.
- Review of hand-written text outside the markers in CLAUDE.md and AGENTS.md. agentlore does not lint it.
- Review of every change to hook commands in `.claude/settings.json`. A changed hook command runs on every developer's machine.

### 4. Hooks run with the user's permissions

The Claude Code hooks run `npx -y agentlore@<version>` as the developer, with access to their files, git credentials and `gh` login. A compromised package version, or a hook command changed in a pull request, would run with the same access.

Mitigations:

- The hook command pins an exact version, never a range.
- agentlore has zero runtime dependencies and no install scripts, so there are no transitive packages to compromise.
- Apart from their own background process, hooks run only `git`, `gh` and, with transcript capture on, `claude`. They read the configured sources, write the inbox, the state and a temporary worktree (plus generated files that are out of date, at session start), always exit 0, and never block a session.

What you can add: organizations that manage Claude Code centrally can restrict which hooks run (for example with the `allowManagedHooksOnly` managed setting) and allow agentlore explicitly.

## Out of scope

- A developer machine that is already compromised. An attacker with your user's access can edit memory, settings and the inbox directly.
- The behavior of the agents themselves, and the security of the git host and the npm registry.
