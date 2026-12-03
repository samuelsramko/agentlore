# agentlore

agentlore turns what each developer's coding agent learns into reviewed rules that every agent on the team follows.

Coding agents made each engineer faster, but not the team. Every developer has their own agent setup, memory and rules on their laptop; Claude Code's auto memory, for example, is [not shared across machines](https://code.claude.com/docs/en/memory). So the same decisions get re-made on isolated machines, and review becomes the bottleneck.

After one `npx agentlore init`, Claude Code hooks capture learnings in the background and open or refresh a draft pull request on their own. Merging is the approval. Every developer's agent picks up the merged rules in its next session. Nothing else changes in your workflow.

## How it works

1. **Your agent learns something.** You correct Claude Code ("migrations need a down step") and it saves a memory, or you add a local Cursor rule.
2. **agentlore captures it privately and scrubs it.** When the session ends, a hook copies new learnings into a private inbox on your machine, after removing secrets, emails and home paths.
3. **It opens a draft PR.** At most once a day by default, agentlore pushes a branch with one rule file per learning and opens (or updates) a draft pull request. Your working tree and current branch are never touched.
4. **The team merges.** Reviewers edit, reject or merge the rules like any other change. Merging is the approval.
5. **Every agent loads it.** The merged rules are compiled into CLAUDE.md, AGENTS.md and the Cursor, Copilot and Windsurf rule files, which each agent reads at the start of its next session after a pull.

When a second developer's agent learns the same thing, the existing rule's `seen` count goes up instead of a duplicate being added. [docs/how-it-works.md](docs/how-it-works.md) has the details and a diagram.

## Quickstart

Requirements: Node.js 18 or later, git, and the GitHub CLI (`gh`) for opening pull requests. Without `gh`, agentlore pushes the branch and prints the compare URL.

Run it from a clean working tree, then commit what it created:

```sh
npx agentlore init
git add -A
git commit -m "Set up agentlore"
git push
```

That is the whole setup. Teammates get the hooks through the committed `.claude/settings.json` when they pull; nobody needs to run agentlore again. `init` detects which agents the repo already uses and writes only their files. `init --import` also turns the bullet points in an existing CLAUDE.md or AGENTS.md into rule files; `--no-hooks` and `--no-ci` skip those parts.

## What it writes where

| Path | Contents | Committed |
|---|---|---|
| `.agentlore/config.json` | Team settings (see [Configuration](#configuration)) | yes |
| `.agentlore/rules/<id>.md` | One rule per file: a short imperative body plus front matter (`status`, `scope`, `seen`, `authors`, `origin`, `expires`, `refs`) | yes |
| `.agentlore/decisions/<NNNN>-<slug>.md` | ADR-style decisions; each accepted one compiles to a single line that points at the file | yes |
| `CLAUDE.md`, `AGENTS.md`, `.github/copilot-instructions.md` | A generated block between `<!-- agentlore:begin -->` and `<!-- agentlore:end -->`. Everything outside the markers is left as it is | yes |
| `.cursor/rules/agentlore*.mdc`, `.windsurf/rules/agentlore.md` | Whole files owned by agentlore; scoped rules get their own Cursor file with `globs` | yes |
| `.claude/settings.json` | A SessionStart and a SessionEnd hook, merged into your existing settings | yes |
| `.github/workflows/agentlore.yml` | The CI check ([docs/ci.md](docs/ci.md)) | yes |
| `~/.agentlore/state/<repo>/` | Your private inbox, run state and a log without learning text (folder 700, files 600) | never |

[examples/.agentlore/](examples/.agentlore/) has three rules and a decision. Compiled, they become this block, which is what every agent reads:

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

## Where learnings come from

| Source | Reads | Becomes a candidate |
|---|---|---|
| `claude-memory` | Claude Code auto memory for this repo (`~/.claude/projects/<project>/memory/`) | `feedback` and `project` memories, and untyped ones. `user` and `reference` memories are skipped |
| `claude-local` | `CLAUDE.local.md`; `~/.claude/CLAUDE.md` only with `includeUserLevel` | Bullets and short paragraphs not already in the team block |
| `codex` | `~/.codex/memories/`; `~/.codex/AGENTS.md` only with `includeUserLevel` | The same |
| `cursor-local` | `.cursor/rules/*.mdc` files that are untracked or modified and not written by agentlore | Rule bodies |
| `transcript` | The session transcript, only if `capture.transcripts` is on (off by default) | Durable, team-relevant learnings extracted by your local `claude` CLI, then scrubbed |

Capture only rereads files that changed, drops anything the team already has (same text, or at least 80% word overlap), and drops candidates that are empty, over 600 characters or mostly redacted.

## Privacy and security

- **Local first.** Capture reads files on your machine and writes to a private inbox under `~/.agentlore`. The only thing that leaves your machine is the branch you push to your own git remote for the pull request.
- **Scrubbed before it leaves.** Private keys, known token formats (`sk-`, `sk-ant-`, `ghp_`, `github_pat_`, `AKIA`, `xox*-`, `glpat-`, `npm_` and others), JWTs, connection strings, URLs with credentials, `password=`-style assignments and high-entropy strings become `[redacted]`. Emails become `[email]` and home paths become `~`.
- **Personal memories stay personal.** Claude memories of type `user` and `reference` are never captured. User-level files are read only if the team config allows `capture.includeUserLevel` and you opt in on your own machine.
- **No server, no account, no telemetry.** agentlore runs `git`, `gh` and, only with transcript capture on, your local `claude` CLI. It has no runtime dependencies.
- **Review is the gate.** Nothing reaches the team without a merged pull request. Add `.agentlore/` to CODEOWNERS to decide who approves rules.
- **Lint against poisoning.** Shared memory can be poisoned: Cisco [showed a persistent memory compromise in Claude Code](https://blogs.cisco.com/ai/identifying-and-remediating-a-persistent-memory-compromise-in-claude-code) in April 2026. `agentlore lint` fails on prompt-injection patterns ("ignore previous instructions", hidden or bidirectional Unicode, long base64 blobs, fetch-and-run instructions, `curl | sh`) and on secrets, and the CI check runs it on every pull request that touches `.agentlore/`.
- **Small context.** An ETH Zurich study found that [context files raise inference cost by over 20% and do not generally improve task success](https://arxiv.org/abs/2602.11988), and Anthropic recommends keeping each CLAUDE.md [under 200 lines](https://code.claude.com/docs/en/memory). agentlore enforces a line budget (`budget.maxLines`, default 200): compile warns and lint fails when the block is over it.
- **Hooks run as you.** The hooks run with your user's permissions, use a pinned version (`npx -y agentlore@<version>`), always exit 0 and never block a session.

[SECURITY.md](SECURITY.md) has the threat model and how to report a vulnerability.

## Configuration

`.agentlore/config.json` is merged over these defaults, so it only needs the keys you change:

```json
{
  "version": 1,
  "targets": ["claude", "agents"],
  "budget": { "maxLines": 200 },
  "capture": {
    "sources": ["claude-memory", "claude-local", "codex", "cursor-local"],
    "transcripts": false,
    "includeUserLevel": false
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
- `capture`: which sources to read, whether to extract from transcripts with the local `claude` CLI, and whether to read user-level instruction files. `transcripts` and `includeUserLevel` touch private data, so this shared file only allows them: each developer also opts in on their own machine, in `~/.agentlore/config.json` (`{ "capture": { "transcripts": true } }`) or with `AGENTLORE_TRANSCRIPTS=1` / `AGENTLORE_INCLUDE_USER_LEVEL=1`. See [docs/capture.md](docs/capture.md#private-data-needs-your-own-opt-in).
- `promote`: whether the background run opens pull requests, how often at most, against which base branch, the branch prefix, draft flag and labels it uses, and how many learnings one pull request holds at most (`maxPerPr`; the rest wait for the next one).
- `prune.expireDays`: rules older than this, seen by only one developer and without `refs`, are reported for review.
- `hooks.gitPostCommit`: also run the background capture after each git commit, for agents without session hooks.

## Commands

You rarely need these after `init`; the hooks run capture and promote for you.

| Command | What it does |
|---|---|
| `agentlore init` | Set up `.agentlore/`, the hooks and CI in this repo. Idempotent. [docs/init.md](docs/init.md) |
| `agentlore compile [--check]` | Write the team block into every target; `--check` only reports files that are out of date. [docs/compile.md](docs/compile.md) |
| `agentlore capture` | Collect local learnings into your private inbox. [docs/capture.md](docs/capture.md) |
| `agentlore promote [--dry-run]` | Open or update a draft pull request with your learnings. [docs/promote.md](docs/promote.md) |
| `agentlore drift` | Compare what your agent loads with the team context: stale blocks, local rules that contradict team rules, pending learnings, expired rules. [docs/drift.md](docs/drift.md) |
| `agentlore lint [--strict]` | Check rules for schema, size budget, secrets, prompt injection, conflicts, duplicates and stale refs. [docs/lint.md](docs/lint.md) |
| `agentlore prune [--write] [--issue]` | Report expired, stale and duplicate rules; `--write` removes them through a pull request. [docs/prune.md](docs/prune.md) |
| `agentlore status` | Show the inbox, the last background run and open agentlore pull requests |
| `agentlore hook <event>` | Entry point for the Claude Code hooks. [docs/hooks.md](docs/hooks.md) |

Global flags: `--json`, `--quiet`, `--cwd <dir>`, `--help`, `--version`. Exit codes: 0 ok, 1 findings or a failed check, 2 usage or environment error.

## CI

The GitHub Action in [`action/`](action/) has two modes. `check` runs `agentlore lint` and `agentlore compile --check` on pull requests that touch `.agentlore/` or the generated files. `review` runs `agentlore prune --issue` on a weekly schedule and keeps one issue, "agentlore: weekly context review", up to date. `init` installs a workflow that uses both; [docs/ci.md](docs/ci.md) shows it.

## How it differs from other tools

- **Vendor memory.** Claude Code, Codex, Cursor and Windsurf keep agent memory per user or per machine. GitHub [Copilot Memory](https://docs.github.com/en/copilot/concepts/agents/copilot-memory) is the shared one: Copilot stores repository facts it infers, validates them against the code, and deletes them after 90 days by default, without a team review step. As of December 2026, none of these offers a flow where one developer's agent proposes a learning, a person approves it, and it becomes a rule for everyone.
- **Ruler, rulesync and dotagents.** These sync one set of rule files into each agent's format. agentlore writes several formats too; what it adds is capturing learnings from agents' local memory, provenance for each rule (`origin`, `authors`, `seen`), review of every change through a pull request, and staleness checks (`expires`, `refs`, `prune`). If you only need format sync, those tools do that job. agentlore writes only between its markers and in its own files, so content outside them stays as it is.

## FAQ

**Does it send my code anywhere?**
No. agentlore has no server and no telemetry. It reads local files, keeps a private inbox, pushes a branch to your own git remote and opens the pull request with `gh`. The hooks start it through `npx`, which downloads the pinned version from npm once and then uses its cache. If you turn on `capture.transcripts` (off by default), the session transcript is passed to your local `claude` CLI, which sends it to the model the same way your session did.

**We only use Cursor or Codex. Does it work?**
Yes, with one difference. Compile writes AGENTS.md (read by Codex and other agents) and `.cursor/rules/`, and capture reads Codex memories and local Cursor rules. The automatic background run is started by Claude Code hooks, so without Claude Code, run `agentlore capture` and `agentlore promote` yourself or turn on `hooks.gitPostCommit` ([docs/hooks.md](docs/hooks.md)).

**Does it work in a monorepo?**
Yes. There is one `.agentlore/` per repository. Give a rule a `scope` such as `["services/payments/**"]`: CLAUDE.md and AGENTS.md list it with its path, and Cursor gets a separate rule file with matching `globs`. All rules share one line budget, so keep scoped rules short.

**How do I pause or uninstall it?**
- Stop automatic pull requests for the team: set `"promote": { "auto": false }` in `.agentlore/config.json`. Capture keeps running and `agentlore promote` still works by hand.
- Pause it on your machine only: set `"disableAllHooks": true` in `.claude/settings.local.json`. This turns off every Claude Code hook in that project for you, not only agentlore's.
- Uninstall: remove the two agentlore hook entries from `.claude/settings.json`, delete `.github/workflows/agentlore.yml`, the agentlore files in `.cursor/rules/` and `.windsurf/rules/`, and the block between the markers in CLAUDE.md, AGENTS.md and `.github/copilot-instructions.md`. Keep or delete `.agentlore/`. Each developer can then delete `~/.agentlore/state/` for the repo.

## Contributing and license

Bug reports and pull requests are welcome; see [CONTRIBUTING.md](CONTRIBUTING.md). Changes are listed in [CHANGELOG.md](CHANGELOG.md).

agentlore is licensed under the [Apache License 2.0](LICENSE).
