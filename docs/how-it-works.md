# How agentlore works

agentlore is a loop with one human step. Each developer's machine captures what their agent learned and proposes it in a pull request that changes only `.agentlore/`. The team reviews and merges it. The CI workflow then regenerates the instruction files that agents read, in one separate pull request. Git is the only shared storage. There is no server.

[SPEC.md](../SPEC.md) is the full contract. This page explains the parts and how they fit together.

## The flow

```mermaid
flowchart TD
  subgraph laptop["Each developer's machine"]
    agent["Agent session<br/>Claude Code, Codex, Cursor"] -->|"saves memories and local rules"| local["Local memory and rules"]
    agent -->|"SessionEnd hook"| hook["agentlore hook session-end<br/>returns at once"]
    hook -->|"spawns, detached"| bg["agentlore background<br/>takes a lock"]
    local -->|"capture: changed files only,<br/>skip personal entries, scrub,<br/>drop anything with a secret"| inbox["Private inbox<br/>~/.agentlore/state/REPO/inbox"]
    bg -.->|"runs capture, then promote"| inbox
    inbox -->|"promote: temporary worktree<br/>from origin/main"| branch["Branch agentlore/AUTHOR-TIME<br/>.agentlore/ files only"]
  end
  branch -->|"git push, gh pr create --draft"| pr["Draft pull request"]
  subgraph host["GitHub"]
    pr --> ci["check job: agentlore lint,<br/>compile --check --base HEAD^1"]
    ci --> review{"Team review"}
    review -->|"merge = approve"| main["main: .agentlore/"]
    review -->|"close"| closed["Not shared"]
    main -->|"compile job: compile --pr"| cpr["One pull request on agentlore/compile<br/>with the regenerated files"]
    cpr -->|"merge"| files["main: CLAUDE.md, AGENTS.md, ...<br/>up to date"]
  end
  main -->|"git pull"| next["Claude Code SessionStart:<br/>the fresh block if the files are behind,<br/>and local conflicts"]
  files -->|"git pull"| all["Every agent reads<br/>the instruction files"]
```

## Rules and decisions

The team's context lives in `.agentlore/` in the repository:

- `rules/<id>.md`: one rule per file. The body is one to five imperative sentences. The front matter records `status` (`approved` or `proposed`; only approved rules compile), `scope` (path globs, `["**"]` for the whole repo), `seen` (how many developers' agents learned it), `authors`, `origin` (where it was first captured), and optionally `owner`, `expires` and `refs` (files the rule depends on).
- `decisions/<NNNN>-<slug>.md`: ADR-style records with Context, Decision and Consequences. Only `accepted` decisions compile, as one line each with the path to the full record. Promote adds new decisions as `accepted`, so merging the pull request makes agents follow them; a reviewer sets `status: proposed` to keep one out.
- `confirmations/rules/<id>/<author>.md` (and `confirmations/decisions/<NNNN>/<author>.md`): one small file per developer whose agent learned an existing rule or decision too, holding their name and the date. A rule's `seen` and `authors` count these files, so a confirmation never edits the rule's own file.
- `config.json`: targets, line budget, capture sources and promote settings, merged over the defaults (see [Configuration](#configuration)).
- `README.md`: a short note for people who find the folder.

Front matter is a strict YAML subset (scalars and lists, no nested maps), parsed without dependencies. [examples/.agentlore/](../examples/.agentlore/) has three rules, a decision and a config.

## What it writes where

| Path | Contents | Committed |
|---|---|---|
| `.agentlore/` | Config, rules, decisions, confirmations and a README | yes |
| `CLAUDE.md`, `AGENTS.md`, `.github/copilot-instructions.md` | A generated block between `<!-- agentlore:begin -->` and `<!-- agentlore:end -->`; everything outside the markers stays as it is | yes |
| `.cursor/rules/agentlore*.mdc`, `.windsurf/rules/agentlore.md` | Whole files owned by agentlore; scoped rules get their own Cursor file with `globs` | yes |
| `.claude/settings.json` | A SessionStart and a SessionEnd hook, merged into your settings | yes |
| `.github/workflows/agentlore.yml` | The CI workflow ([ci.md](ci.md)) | yes |
| `~/.agentlore/state/<repo>/` | Your private inbox, run state and a log without learning text (folder 700, files 600) | never |

## Compile

Compile renders one model into every configured target:

| Target | File | How it is written |
|---|---|---|
| `claude` | `CLAUDE.md` | Block between the markers |
| `agents` | `AGENTS.md` (Codex, Jules, Amp, Gemini CLI and others) | Block between the markers |
| `copilot` | `.github/copilot-instructions.md` | Block between the markers |
| `cursor` | `.cursor/rules/agentlore.mdc`, plus `agentlore-<scope>.mdc` per scope | Whole files with `alwaysApply` or `globs` |
| `windsurf` | `.windsurf/rules/agentlore.md` | Whole file, `trigger: always_on` |

Everything outside the markers is preserved, so hand-written instructions and agentlore's block live in the same file. The block lists global rules first (by id), then scoped rules (by scope, then id), then accepted decisions by number. It tells the agent to follow the rules and, if one blocks its task or looks wrong, to say so and propose a change to `.agentlore/` instead of working around it. The examples compile to:

```markdown
# Team context
Rules and decisions this team agreed on. Follow them; if one blocks your task or looks wrong, say so and propose a change to .agentlore/ instead of working around it.

## Rules
- Use pnpm, not npm. Use pnpm for every install and script. The lockfile is pnpm-lock.yaml; never commit package-lock.json.
- (db/migrations/**) Migrations need a down step. Every migration in db/migrations must have a down step that reverses it. CI runs down, then up, on a copy of the schema.
- (src/payments/**) Amounts are integers in minor units. Store and pass money as integer minor units (cents) with a currency code. Never use floats for amounts; convert only when formatting for display.

## Decisions
- 0001 Payments go through the ledger service: All writes to balances go through services/ledger. (.agentlore/decisions/0001-payments-go-through-the-ledger-service.md)
```

The block must fit `budget.maxLines` (default 200). Compile warns when it is over and lint fails. Every line costs context in every session: an [ETH Zurich study](https://arxiv.org/abs/2602.11988) found context files raise inference cost by over 20% without generally improving task success, and the Claude Code documentation recommends keeping CLAUDE.md [under 200 lines](https://code.claude.com/docs/en/memory).

Pull requests change only `.agentlore/`. The instruction files are regenerated after the merge by the workflow's `compile` job (`agentlore compile --pr`), so two developers' pull requests never conflict on CLAUDE.md, and a reviewer's edit never makes a generated file stale. Run `agentlore compile` yourself when you want the files on disk updated now. See [compile.md](compile.md).

Several developers' pull requests can be open at the same time and merge in any order:

- Confirming the same rule adds a separate file per developer under `.agentlore/confirmations/`, so the pull requests touch different files.
- Each pull request that adds a decision takes the next number on the base branch, so two of them can take the same one. Lint only warns about it, so both pass the check. After the merge, the `compile` job gives the decision that reached the base branch later the next free number (it renames the file and sets its `id`) in the same pull request as the regenerated files. Once that merges, the numbers are unique again, and a decision that already had its number keeps it.

## Capture

Capture reads the enabled sources (by default Claude Code memory, Codex memories and local Cursor rules; optionally `CLAUDE.local.md` and transcripts) and turns new entries into candidates in the private inbox. It:

1. reads only files whose hash changed since the last run, at most 64 KB per file and 512 KB per run; on the first run on a machine, only Claude memories from the last `capture.backfillDays` days (30);
2. skips Claude memories of type `user` and `reference`, first-person lines in local instruction files, entries that look personal, and user-level files and transcripts unless both the team config and you turned them on;
3. scrubs each candidate (secrets and tokens become `[redacted]`, emails `[email]`, home paths `~`) and drops it when the scrubber found a secret or an email;
4. drops candidates that are empty or longer than 600 characters;
5. skips learnings the team or your inbox already has: the same fingerprint, at least 80% word overlap, or a near-identical title. A team rule that does not list you yet is not skipped: promote adds your confirmation, which raises its `seen`.

Claude Code keeps auto memory in `~/.claude/projects/<project>/memory/` (or under `$CLAUDE_CONFIG_DIR`), where `<project>` is the repository's absolute path with every character outside `A-Z`, `a-z` and `0-9` replaced by `-`. See [capture.md](capture.md).

## Promote

Promote turns inbox candidates into a pull request without touching your working tree or current branch:

1. It finds your open agentlore pull request with `gh`, fetches the base branch and adds a temporary git worktree from `origin/<base>` (or from your open branch, merged with base).
2. For each candidate it either confirms an existing rule or decision that matches (adds a file with your name under `.agentlore/confirmations/`, which raises its `seen`) or writes a new rule (`approved`) or decision (`accepted`, the next number). At most `promote.maxPerPr` (15) learnings go into one pull request; the rest wait.
3. It commits only `.agentlore/`, pushes, and runs `gh pr create --draft --label agentlore`. The body lists each item with its origin and shows the line agents will read. Without `gh` (a manual run), it pushes the branch and prints the compare URL, and later runs add to that branch until it is merged.
4. It removes the worktree and records what it promoted.

In the background, promote runs with `--auto`: only when `promote.auto` is true, at least `promote.minIntervalHours` (24) have passed since the last one, `gh` is installed and `.agentlore/` is on `origin/<base>`. See [promote.md](promote.md).

## Hooks and the background run

`init` merges two Claude Code hooks into `.claude/settings.json`. They run `npx -y @samthebuilder/agentlore@<version>` pinned to the version that installed them, or, when `@samthebuilder/agentlore` is a dependency in `package.json`, `node_modules/.bin/agentlore` with that npx command as the fallback.

- **SessionStart** runs synchronously and answers in about a second at most. It never writes to the working tree. If the compiled files are behind `.agentlore/` (for example after you pull a merge whose regenerated files have not merged yet), it hands the agent the freshly rendered team block as `additionalContext` instead of rewriting files. If one of your local rules contradicts a team rule, it adds up to three `agentlore:` lines saying so. After a background run opened or updated your pull request, it shows you a one-time note with the link.
- **SessionEnd** spawns `agentlore background` as a detached process and returns immediately; the end-to-end test requires under 500 ms. The background process takes a lock, runs capture, then promote with `--auto`, and appends one line to `log.jsonl`. `agentlore pause` turns this off for you.

Every hook path catches all errors and exits 0, so agentlore never fails or blocks a session. `hooks.gitPostCommit` adds the same background run after each git commit, for agents without session hooks. See [hooks.md](hooks.md).

## Local state

Nothing here is committed or sent anywhere.

```
~/.agentlore/                      ($AGENTLORE_HOME)
  config.json                      your own opt-ins (transcripts, user-level files)
  state/<repo>-<hash>/             one per repository, mode 700
    inbox/<fingerprint>.json       one candidate per file, mode 600
    state.json                     source hashes, last capture and promote, promoted fingerprints, your PR, paused
    log.jsonl                      one line per background run, no learning text
    notice.json                    the last background run announced at SessionStart
    lock                           present while a background run is active
```

## Configuration

`.agentlore/config.json` is merged over these defaults, so it only needs the keys you change:

```json
{
  "version": 1,
  "targets": ["claude", "agents"],
  "budget": { "maxLines": 200 },
  "capture": {
    "sources": ["claude-memory", "codex", "cursor-local"],
    "transcripts": false,
    "includeUserLevel": false,
    "backfillDays": 30
  },
  "promote": {
    "auto": true,
    "minIntervalHours": 24,
    "base": "main",
    "branchPrefix": "agentlore/",
    "draft": true,
    "labels": ["agentlore"],
    "maxPerPr": 15
  },
  "prune": { "expireDays": 180 },
  "hooks": { "gitPostCommit": false }
}
```

- `targets`: any of `claude`, `agents`, `cursor`, `copilot`, `windsurf`.
- `budget.maxLines`: the most lines the compiled block may have.
- `capture.sources`: which sources to read. Add `claude-local` to read `CLAUDE.local.md`.
- `capture.transcripts`, `capture.includeUserLevel`: allow transcript capture and user-level files. This shared file only allows them; each developer also opts in on their own machine ([capture.md](capture.md#private-data-needs-your-own-opt-in)).
- `capture.backfillDays`: how far back the first capture on a machine reads Claude memories; `0` reads all.
- `promote`: whether the background run opens pull requests, how often at most, the base branch, branch prefix, draft flag, labels, and the most learnings per pull request.
- `prune.expireDays`: rules older than this, seen by one developer (no confirmations) and without `refs`, are reported for review.
- `hooks.gitPostCommit`: also run the background capture after each git commit.

## Checks

- `agentlore lint` checks the schema, the line budget, secrets, prompt-injection patterns, conflicting and duplicate rules, expiry and missing `refs`. CI runs it on every pull request that touches `.agentlore/` ([ci.md](ci.md), [lint.md](lint.md)).
- `agentlore drift` compares what your agent actually loads with the team context ([drift.md](drift.md)).
- `agentlore prune` finds expired, stale and duplicate rules, and in CI keeps a weekly review issue up to date ([prune.md](prune.md)).
- `agentlore status` says whether the background runs work and why not ([status.md](status.md)).
- `agentlore doctor` checks the setup (hooks, `gh`, the GitHub setting the workflow needs) and prints the fix for each problem ([doctor.md](doctor.md)).

## Limits

- The automatic loop starts from Claude Code hooks. With other agents, run `agentlore capture` and `agentlore promote` yourself or turn on `hooks.gitPostCommit`.
- Scrubbing and the injection checks match patterns. They catch common formats, not every possible secret or every harmful instruction, which is why every rule goes through human review.
- Matching the same learning compares words and titles, not meaning, and contradiction detection looks for the same key terms with opposite polarity (always and never, use and don't use).
- Two pull requests open at the same time that both add the same new rule or decision (the same title) add the same file, so the second has a merge conflict in it. Keep one version and add the other developer to its `authors`.
- The `compile` job renumbers shared decision numbers only after merges to the default branch. Elsewhere, run `agentlore compile --pr` or rename the later decision yourself. References to the old number (`supersedes`, text) are not rewritten.
- Pull requests are opened with the GitHub CLI, and the `compile` job is a GitHub Actions workflow. On other git hosts, agentlore pushes the branch and you open the pull request; after merges, run `agentlore compile` and commit the result.
- The scrubber matches patterns and misses secrets phrased in ways it does not know. Pull request review is the backstop.
