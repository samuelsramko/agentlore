# agentlore

Team memory for coding agents. What one developer's agent learns becomes a reviewed rule that every agent on the team reads.

Coding agents keep their memory per user and per machine. Claude Code's auto memory, for example, is [not shared across machines](https://code.claude.com/docs/en/memory). agentlore collects those learnings on each developer's machine, proposes them to the team in a draft pull request, and after the merge writes them into the files each agent reads: CLAUDE.md, AGENTS.md, Copilot instructions, and Cursor and Windsurf rules. Git is the only shared storage. There is no server and no account.

## How it works

1. **Your agent learns something.** You correct Claude Code ("migrations need a down step") and it saves a memory, or you add a local Cursor rule.
2. **agentlore captures it on your machine.** When a Claude Code session ends, a hook copies new learnings into a private inbox under `~/.agentlore`. It scrubs secrets, emails and home paths first, and drops any learning in which it found a secret or an email.
3. **It opens a draft pull request.** At most once a day, agentlore pushes a branch with one file per learning under `.agentlore/` and opens or updates your draft pull request. Your working tree and current branch are not touched.
4. **The team reviews it.** Reviewers edit or delete files in the pull request, or merge it. Merging is the approval, for rules and decisions alike.
5. **Every agent reads it.** After the merge, the agentlore workflow regenerates the instruction files and opens one pull request with them. Until that one merges, Claude Code sessions get the new rules from the SessionStart hook.

When a second developer's agent learns the same thing, their pull request adds a small confirmation file with their name next to the existing rule, and the rule's `seen` count goes up. "The same" means the same text, at least 80% word overlap, or a near-identical title. A paraphrase in other words becomes a new rule; `lint` and `prune` report near-duplicates.

Pull requests from several developers can be open at the same time and merge in any order. Confirmations of the same rule are separate files, so they never conflict. Two pull requests that each add the next decision number both pass the check; after the merge, the workflow's `compile` job gives the decision that merged later the next free number, in its pull request with the regenerated files.

[How it works](https://github.com/samuelsramko/agentlore/blob/main/docs/how-it-works.md) has the details and a diagram.

## Quickstart

You need Node.js 18 or later, git, a GitHub repository, and the GitHub CLI (`gh`, logged in) on each developer's machine for the automatic pull requests.

The npm package is [`@samthebuilder/agentlore`](https://www.npmjs.com/package/@samthebuilder/agentlore); the command it installs is `agentlore`.

From a clean working tree:

```sh
npm i -D @samthebuilder/agentlore   # optional: faster hooks, see below
npx @samthebuilder/agentlore init
git switch -c set-up-agentlore
git add -A
git commit -m "Set up agentlore"
git push -u origin set-up-agentlore
gh pr create --fill
```

Merge that pull request. Teammates get the hooks from the committed `.claude/settings.json` when they pull; nobody else has to run agentlore. Until `.agentlore/` is on the default branch, the hooks capture learnings but open no pull requests.

`init` finds which agents the repository already uses and writes only their files. `init --import` turns the bullet points of an existing CLAUDE.md or AGENTS.md into rules; add `--remove-originals` to delete the imported lines. `--no-hooks` and `--no-ci` skip those parts. See [init](https://github.com/samuelsramko/agentlore/blob/main/docs/init.md).

### The GitHub setting the workflow needs

After each merge that changes `.agentlore/`, the workflow's `compile` job opens a pull request with the regenerated instruction files. GitHub allows that only after one of these:

- Under Settings > Actions > General > Workflow permissions, turn on "Allow GitHub Actions to create and approve pull requests".
- Or add a repository secret `AGENTLORE_TOKEN`: a fine-grained token with read and write access to contents and pull requests. Use the secret if your branch rules require status checks, because pull requests opened with the default token start no workflows.

Without either, the job pushes the branch `agentlore/compile`, fails, and says which setting is missing. You can open that pull request by hand. See [CI](https://github.com/samuelsramko/agentlore/blob/main/docs/ci.md).

`npx @samthebuilder/agentlore doctor` checks this setting, the hooks and `gh`, and prints the fix for each problem it finds.

### Faster hooks

The hooks run at every Claude Code session start and end. By default they run `npx -y @samthebuilder/agentlore@<version>`, which takes a few hundred milliseconds even when npm has the package cached. If `@samthebuilder/agentlore` is in your `package.json` when you run `init` (`npm i -D @samthebuilder/agentlore`), the hooks run `node_modules/.bin/agentlore` instead, in about 50 ms, and fall back to `npx` in a clone without `node_modules`. Run `npx @samthebuilder/agentlore init` again after you add or remove the dependency.

## What leaves your machine

- **The inbox stays local.** Capture writes to `~/.agentlore/state/` (folder mode 700, files 600). Its log has counts and errors, never learning text.
- **The pull request.** Promote pushes a branch with rule and decision files to your `origin` and opens the pull request with `gh`, under your git name. Each item is scrubbed again before it is written. `npx @samthebuilder/agentlore promote --dry-run --verbose` prints the exact text first.
- **What capture reads.** By default: Claude Code auto memory for this repository (memories of type `feedback` and `project`, and untyped ones; never `user` or `reference`), Codex memories whose working folder is in this repository, and Cursor rules in `.cursor/rules/` that are not committed. It reads `CLAUDE.local.md` only when the team adds `claude-local` to `capture.sources`, and skips first-person lines there ("ask me before ..."). Session transcripts and user-level files such as `~/.claude/CLAUDE.md` need the team config and your own opt-in on your machine. See [capture](https://github.com/samuelsramko/agentlore/blob/main/docs/capture.md).
- **What the scrubber catches.** Private keys, known token formats, JWTs, connection strings, URLs with credentials, `password=`-style assignments and long random-looking strings become `[redacted]`; emails become `[email]`; home paths become `~`. A learning with a secret or an email is dropped, not shared. The scrubber matches patterns. It also covers common command-line and prose forms (`curl -u user:pass`, `mysql -pPASS`, "the password is ..."), but it misses formats it does not know and secrets phrased some other way. Review the pull request like any other diff.
- **Network.** `git fetch` and `git push` to your remote, `gh` calls to GitHub, and `npx`, which downloads the pinned agentlore version from npm when it is not cached. With transcript capture on (off by default), scrubbed turns of the session go to your local `claude` CLI, which sends them to the model as your session did. agentlore has no telemetry and no runtime dependencies.
- **Hooks run as you.** They have your user's permissions, pin an exact version, always exit 0 and never block a session. A change to the hook command in `.claude/settings.json` runs on every developer's machine, so review it like code.

In CI, `agentlore lint` checks every pull request that touches `.agentlore/`. It fails on values the scrubber recognizes, on common prompt-injection patterns ("ignore previous instructions", hidden Unicode, `curl ... | sh`) and on schema errors. It is a pattern check: an instruction that is harmful but plainly worded passes it. Review is the gate. Add `.agentlore/` to CODEOWNERS to choose who approves. [SECURITY.md](https://github.com/samuelsramko/agentlore/blob/main/SECURITY.md) has the threat model.

## Pause, resume, uninstall

- **For yourself:** `npx @samthebuilder/agentlore pause` stops the background capture and pull requests for you in this repository. Your agent still gets the team context. `npx @samthebuilder/agentlore resume` turns them back on. `AGENTLORE_AUTO=0` in your environment also pauses.
- **For the team:** set `"promote": { "auto": false }` in `.agentlore/config.json`. Capture keeps filling each developer's inbox, and `npx @samthebuilder/agentlore promote` still works by hand.
- **Uninstall:** `npx @samthebuilder/agentlore uninstall` removes the hooks from `.claude/settings.json`, the workflow (unless you edited it), the generated blocks and files, and the git post-commit hook. Your rules in `.agentlore/` stay; `--purge` removes them and your local inbox too. `--dry-run` lists the changes first. Commit the result.

## Commands

After `init` you rarely need these; the hooks run capture and promote. Every command takes `--help`, `--json`, `--quiet` and `--cwd <dir>`. Exit codes: 0 ok, 1 findings or a failed check, 2 usage or environment error.

| Command | What it does |
|---|---|
| `agentlore init` | Set up `.agentlore/`, the hooks and the workflow. Safe to run again. |
| `agentlore compile [--check]` | Write the team block into every target file; `--check` only reports. |
| `agentlore capture` | Collect local learnings into your private inbox. |
| `agentlore promote [--dry-run] [--verbose]` | Open or update your draft pull request. |
| `agentlore status` | Inbox, last run, your last agentlore pull request, and why auto-promote is not running. |
| `agentlore doctor` | Check the setup: Node, the hooks (and that they run), `gh`, the GitHub setting the workflow needs, pause and privacy settings. Prints the fix for each problem. |
| `agentlore drift` | Compare what your agent loads with the team context. |
| `agentlore lint [--strict]` | Check rules: schema, size, secrets, prompt-injection patterns, conflicts, duplicates. |
| `agentlore prune` | Report expired, stale and duplicate rules; remove them through a pull request. |
| `agentlore pause`, `resume` | Stop or restart the background runs for you in this repository. |
| `agentlore uninstall` | Remove the hooks, the workflow and the generated blocks. |

Each command has a page in [docs/](https://github.com/samuelsramko/agentlore/blob/main/docs/README.md).

## Limits

- The automatic loop starts from Claude Code hooks. Without Claude Code, run `agentlore capture` and `agentlore promote` yourself, or set `hooks.gitPostCommit` to run them after each commit.
- Automatic pull requests need GitHub and `gh` on each developer's machine. Without `gh`, learnings wait in the inbox and `agentlore status` says why; a manual `agentlore promote` pushes the branch and prints a compare URL. On other git hosts, run `agentlore compile` after merges and commit the result.
- Until the pull request with the regenerated files merges, only Claude Code sessions see newly merged rules (through the SessionStart hook). Codex, Cursor and Copilot read the files on disk.
- Two pull requests open at the same time that both add the same new rule or decision (the same title) add the same file, so the second one has a merge conflict in it. It is the same learning: keep one version and add the other developer to its `authors`.
- Decision numbers that two merged pull requests both took are renumbered by the workflow's `compile` job, which runs after merges to the default branch. For pull requests into another branch, or without the workflow, run `agentlore compile --pr` or rename the later decision yourself; `lint` warns until then.
- Matching the same learning across developers compares words and titles, not meaning.
- The scrubber, `lint` and the conflict check are heuristics: they match patterns, catch common cases and miss others. Pull request review is the backstop.
- The first capture on a machine reads Claude memories from the last 30 days only (`capture.backfillDays`).
- Tested on Linux (Node.js 18, 20 and 22) and macOS. Windows is not tested.

## FAQ

**Does it send my code anywhere?**
No. It reads local files, keeps a private inbox, pushes a branch to your own remote and opens the pull request with `gh`. There is no agentlore server.

**What was the message about a pull request at the start of my session?**
After a background run opens or updates your pull request, the next Claude Code session shows a one-time note with its link. Run `npx @samthebuilder/agentlore promote --dry-run --verbose` to see what the next one would contain, or `npx @samthebuilder/agentlore pause` to stop.

**How do I change a rule?**
Edit or delete its file in `.agentlore/` in a pull request, also in an agentlore pull request. Nothing needs to be run. Don't edit the block between the agentlore markers in CLAUDE.md; the workflow regenerates it, and the check fails on hand edits.

**We only use Cursor or Codex. Does it work?**
Partly. Compile writes AGENTS.md and `.cursor/rules/`, and capture reads Codex memories and local Cursor rules. The automatic run starts from Claude Code hooks, so run `agentlore capture` and `agentlore promote` yourself or set `hooks.gitPostCommit`.

**Does it work in a monorepo?**
Yes. There is one `.agentlore/` per repository. Give a rule a `scope` such as `["services/payments/**"]`. CLAUDE.md and AGENTS.md list it with its path, and Cursor gets a separate rule file with matching `globs`. All rules share one line budget (`budget.maxLines`, default 200).

**How is this different from tools that sync one rule file into every agent's format?**
agentlore writes several formats too, but its job is the loop around them: capture from each developer's agent memory, review in a pull request, provenance for each rule (`origin`, `authors`, `seen`), and expiry. If you only need format sync, a sync tool is simpler.

## Contributing and license

Bug reports and pull requests are welcome; see [CONTRIBUTING.md](https://github.com/samuelsramko/agentlore/blob/main/CONTRIBUTING.md). Changes are listed in [CHANGELOG.md](https://github.com/samuelsramko/agentlore/blob/main/CHANGELOG.md).

agentlore is licensed under the [Apache License 2.0](https://github.com/samuelsramko/agentlore/blob/main/LICENSE).
