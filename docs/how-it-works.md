# How agentlore works

agentlore is a loop with one human step. Each developer's machine captures what their agent learned and proposes it as a pull request; the team reviews and merges; every machine compiles the merged rules into the files its agents read. Git is the only shared storage. There is no server.

[SPEC.md](../SPEC.md) is the full contract. This page explains the parts and how they fit together.

## The flow

```mermaid
flowchart TD
  subgraph laptop["Each developer's machine"]
    agent["Agent session<br/>Claude Code, Codex, Cursor"] -->|"saves memories and local rules"| local["Local memory and rules"]
    agent -->|"SessionEnd hook"| hook["agentlore hook session-end<br/>returns at once"]
    hook -->|"spawns, detached"| bg["agentlore background<br/>takes a lock"]
    local -->|"capture: changed files only,<br/>skip personal entries, scrub"| inbox["Private inbox<br/>~/.agentlore/state/REPO/inbox"]
    bg -.->|"runs capture, then promote"| inbox
    inbox -->|"promote: temporary worktree<br/>from origin/main"| branch["Branch agentlore/AUTHOR-TIME<br/>rule files and compiled files"]
  end
  branch -->|"git push, gh pr create --draft"| pr["Draft pull request"]
  subgraph host["Git host"]
    pr --> ci["CI: agentlore lint,<br/>agentlore compile --check"]
    ci --> review{"Team review"}
    review -->|"merge = approve"| main["main: .agentlore/ and the<br/>compiled instruction files"]
    review -->|"close"| closed["Not shared"]
  end
  main -->|"git pull"| next["Every agent's next session<br/>SessionStart: inject the fresh block if stale,<br/>report conflicts"]
```

## Rules and decisions

The team's context lives in `.agentlore/` in the repository:

- `rules/<id>.md`: one rule per file. The body is one to five imperative sentences. The front matter records `status` (`approved` or `proposed`; only approved rules compile), `scope` (path globs, `["**"]` for the whole repo), `seen` (how many developers' agents learned it), `authors`, `origin` (where it was first captured), and optionally `owner`, `expires` and `refs` (files the rule depends on).
- `decisions/<NNNN>-<slug>.md`: ADR-style records with Context, Decision and Consequences. Only `accepted` decisions compile, as one line each with the path to the full record.
- `config.json`: targets, line budget, capture sources and promote settings. It is merged over the defaults.

Front matter is a strict YAML subset (scalars and lists, no nested maps), parsed without dependencies. [examples/.agentlore/](../examples/.agentlore/) has three rules and a decision.

## Compile

Compile renders one model into every configured target:

| Target | File | How it is written |
|---|---|---|
| `claude` | `CLAUDE.md` | Block between `<!-- agentlore:begin -->` and `<!-- agentlore:end -->` |
| `agents` | `AGENTS.md` (Codex, Jules, Amp, Gemini CLI and others) | Block between the markers |
| `copilot` | `.github/copilot-instructions.md` | Block between the markers |
| `cursor` | `.cursor/rules/agentlore.mdc`, plus `agentlore-<scope>.mdc` per scope | Whole files with `alwaysApply` or `globs` |
| `windsurf` | `.windsurf/rules/agentlore.md` | Whole file, `trigger: always_on` |

Everything outside the markers is preserved, so hand-written instructions and agentlore's block live in the same file. The block lists global rules first (by id), then scoped rules (by scope, then id), then accepted decisions by number. It tells the agent to follow the rules and, if one blocks its task or looks wrong, to say so and propose a change to `.agentlore/` instead of working around it.

The block must fit `budget.maxLines` (default 200). Compile warns when it is over and lint fails. The budget exists because long context files cost more without helping: an [ETH Zurich study](https://arxiv.org/abs/2602.11988) found context files raise inference cost by over 20% without generally improving task success, and Anthropic recommends keeping CLAUDE.md [under 200 lines](https://code.claude.com/docs/en/memory).

## Capture

Capture reads the enabled sources (Claude Code memory, `CLAUDE.local.md`, Codex memories, local Cursor rules, and optionally transcripts) and turns new entries into candidates in the private inbox. It:

1. reads only files whose hash changed since the last run;
2. skips Claude memories of type `user` and `reference`, and user-level files unless `capture.includeUserLevel` is on;
3. drops entries the team already has: the same fingerprint (normalized title and body) or at least 80% word overlap;
4. scrubs each candidate: secrets and tokens become `[redacted]`, emails `[email]`, home paths `~`;
5. drops candidates that are empty, longer than 600 characters after scrubbing, or mostly redacted.

Claude Code keeps auto memory in `~/.claude/projects/<project>/memory/` (or under `$CLAUDE_CONFIG_DIR`), where `<project>` is the repository's absolute path with every character outside `A-Z`, `a-z` and `0-9` replaced by `-`.

## Promote

Promote turns inbox candidates into a pull request without touching your working tree or current branch:

1. It fetches the base branch and adds a temporary git worktree from `origin/<base>` on a new branch `agentlore/<author>-<YYYYMMDD-HHmm>`.
2. For each candidate it either updates an existing rule that matches (increments `seen`, adds the author) or writes a new rule. Decisions are written as `proposed`.
3. It runs compile in the worktree, commits, pushes, and runs `gh pr create --draft --label agentlore`. The body lists each item with its origin and states that merging approves it. Without `gh`, it pushes the branch and prints the compare URL.
4. It removes the worktree and records what it promoted. If you already have an open agentlore pull request, it pushes to that branch instead of opening another.

In the background, promote runs with `--auto`: only when `promote.auto` is true and at least `promote.minIntervalHours` (default 24) have passed since the last one.

## Hooks and the background run

`init` merges two Claude Code hooks into `.claude/settings.json`. Both run `npx -y agentlore@<version>`, pinned to the version that installed them.

- **SessionStart** runs synchronously and finishes in well under 1.5 seconds. It never writes to the working tree. If the compiled files are out of date with `.agentlore/` (for example right after a pull), it hands the agent the freshly rendered team block as `additionalContext` (capped to `budget.maxLines`) instead of rewriting files. If one of your local rules contradicts a team rule, it adds up to three `agentlore:` lines saying so. Otherwise it prints nothing.
- **SessionEnd** spawns `agentlore background` as a detached process and returns immediately; the end-to-end test requires under 500 ms. The background process takes a lock (stale after 10 minutes), runs capture, then promote with `--auto`, and appends one line to `log.jsonl`.

Every hook path catches all errors and exits 0, so agentlore never fails or blocks a session. `hooks.gitPostCommit` adds the same background run after each git commit, for agents without session hooks. See [hooks.md](hooks.md).

## Local state

Nothing here is committed or sent anywhere.

```
~/.agentlore/                      ($AGENTLORE_HOME)
  state/<repo>-<hash>/           one per repository, mode 700
    inbox/<fingerprint>.json     one candidate per file, mode 600
    state.json                   source hashes, last capture and promote, promoted fingerprints, open PR
    log.jsonl                    one line per background run, capped at 1,000 lines, no learning text
    lock                         present while a background run is active
```

## Checks after merge

- `agentlore lint` checks the schema, the line budget, secrets, prompt injection, conflicting and duplicate rules, expiry and missing `refs`. CI runs it on every pull request that touches `.agentlore/` ([ci.md](ci.md), [lint.md](lint.md)).
- `agentlore drift` compares what your agent actually loads with the team context ([drift.md](drift.md)).
- `agentlore prune` finds expired, stale and duplicate rules, and in CI keeps a weekly review issue up to date ([prune.md](prune.md)).

## Limits

- The automatic loop starts from Claude Code hooks. With other agents, run `agentlore capture` and `agentlore promote` yourself or turn on `hooks.gitPostCommit`.
- Scrubbing and the injection checks match patterns. They catch common formats, not every possible secret or every harmful instruction, which is why every rule goes through human review.
- Contradiction detection is a heuristic: the same key terms with opposite polarity (always and never, use and don't use). It does not understand meaning.
- Pull requests are opened with the GitHub CLI. On other git hosts, agentlore pushes the branch and you open the pull request.
