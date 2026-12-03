# Hooks: the autonomous loop

After `npx @samthebuilder/agentlore init`, nobody has to run agentlore by hand. Two Claude Code hooks (and, optionally, a git hook) do the work:

```
session starts ──> agentlore hook session-start   (reads only; gives the agent newer team rules and conflicts, tells you about a new PR once)
session ends   ──> agentlore hook session-end     (starts a detached background run, returns at once)
                     └─> agentlore background: lock -> capture --auto -> promote --auto -> log -> unlock
git commit     ──> .git/hooks/post-commit       (optional; same background run)
```

Every hook exits 0, prints nothing on stderr, never blocks a session, and never touches your working tree or current branch.

Loop guards: `hook` and `background` exit at once when `AGENTLORE_NESTED` is set (the transcript extractor sets it for its nested `claude -p`), and `hook` also when `AGENTLORE_BACKGROUND` is set (everything the background run starts inherits it). agentlore's own commits run with git hooks disabled.

## What init installs

`init` merges these entries into `.claude/settings.json` (shared with the team, committed):

```json
{ "hooks": {
  "SessionStart": [{ "hooks": [{ "type": "command", "command": "npx -y @samthebuilder/agentlore@<version> hook session-start 2>/dev/null || true", "timeout": 15 }] }],
  "SessionEnd":   [{ "hooks": [{ "type": "command", "command": "npx -y @samthebuilder/agentlore@<version> hook session-end 2>/dev/null || true", "timeout": 15 }] }]
} }
```

When the repository's `package.json` lists `@samthebuilder/agentlore` as a dependency or devDependency, init installs a local-first command instead:

```sh
if [ -x "$CLAUDE_PROJECT_DIR/node_modules/.bin/agentlore" ]; then "$CLAUDE_PROJECT_DIR/node_modules/.bin/agentlore" hook session-start; else npx -y @samthebuilder/agentlore@<version> hook session-start; fi 2>/dev/null || true
```

It runs the installed binary and falls back to the pinned `npx` in a clone without `node_modules` (or when `CLAUDE_PROJECT_DIR` is unset). Running init again switches between the two shapes when you add or remove the dependency, and moves the version pin forward. `status` and `uninstall` recognize both.

### What they cost

Claude Code waits for SessionStart hooks before it sends the first prompt, and the hooks run at every session start and end. agentlore itself answers in about 50 ms. Starting it through `npx -y @samthebuilder/agentlore@<version>` adds a few hundred milliseconds even when npm has the package cached, and more when npm has to ask the registry. The local-first command avoids that once `npm install` has run, which is why `npm i -D @samthebuilder/agentlore` is recommended.

The `timeout` matters for SessionEnd: Claude Code gives SessionEnd hooks 1.5 seconds by default, and a per-hook `timeout` raises that budget, so the 15 leaves time for `npx`.

`2>/dev/null || true` keeps a failing `npx` (offline, registry down) silent: the command exits 0 with no output, so Claude Code shows no "hook failed" notice. Only stderr is dropped; the SessionStart JSON on stdout reaches Claude Code unchanged. Claude Code runs these commands with `sh` (Git Bash on Windows).

The groups have no `matcher` on purpose. After `clear` and `compact` the earlier context is gone, and `resume` and `fork` carry an old copy of it, so the fresh team block and the conflict notes belong in every SessionStart. Capture after any SessionEnd reason is wanted too.

## session-start

Claude Code sends a JSON payload on stdin (`session_id`, `transcript_path`, `cwd`, `hook_event_name: "SessionStart"`, `source`: `startup`, `resume`, `clear`, `compact` or `fork`). agentlore reads it with a 200 ms timeout. Empty or invalid input is fine. It uses `cwd` (or `CLAUDE_PROJECT_DIR`) to find the repo and does nothing in a repo without `.agentlore/config.json`.

It does not write to the working tree. It checks whether the generated files (CLAUDE.md, AGENTS.md, ...) are behind `.agentlore/`, as `agentlore compile --check` does. Right after a merge they usually are, until the pull request with the regenerated files merges. Then it gives the agent the freshly rendered team block instead of rewriting files:

```json
{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"agentlore: the team context below is newer than your local CLAUDE.md; where they differ, follow this one\n# Team context\n..."}}
```

The block is capped to `budget.maxLines`, and the whole `additionalContext` to 9,000 characters, cut at a line boundary with a note: Claude Code replaces a longer `additionalContext` (over 10,000 characters) with a file path and a short preview. The output is written in full even when stdout is a non-blocking pipe.

When one of your local instructions (CLAUDE.local.md, your user-level CLAUDE.md, a local Cursor rule, a Claude memory) contradicts a team rule, found by `agentlore drift`'s `conflictsForSession`, the same `additionalContext` gets a header line and up to 3 conflicts:

```
agentlore: your local instructions conflict with team rules. Follow the team rule, or propose a change to .agentlore/ instead of working around it.
agentlore: a line in CLAUDE.local.md conflicts with team rule "Use pnpm, not npm"
```

These lines never quote a file name or text from a local file, because a tracked `.cursor/rules` file can come from anyone's pull request: only a fixed description of the source and the title of a team rule that passes the injection check. The conflict check is skipped when it would take too long.

After a background run opened or updated your pull request, the next session start also shows you (not the agent) a one-time note as `systemMessage`:

```
agentlore opened draft PR #7 with 2 learnings from your coding agent: https://github.com/example/app/pull/7
```

The first note also says how to preview the next one (`npx @samthebuilder/agentlore promote --dry-run`) and how to stop (`npx @samthebuilder/agentlore pause`). Runs older than 7 days are never announced, and there is no note after a compaction. It reads only `log.jsonl` and `state.json` and never calls `gh`; `notice.json` in the state dir remembers what was announced.

When everything is current, nothing conflicts and there is nothing to announce, the hook prints nothing. It answers within about 1.1 s. It also installs or removes the git post-commit hook to match `hooks.gitPostCommit` (see below).

Run `npx @samthebuilder/agentlore compile` when you want the files on disk updated.

## session-end

The payload carries `transcript_path`, `cwd` and `reason` (`clear`, `resume`, `logout`, `prompt_input_exit` or `other`). Unless you paused agentlore here (`agentlore pause`, or `AGENTLORE_AUTO=0`), the hook starts `agentlore background --event session-end --cwd <repo> [--transcript <path>]` as a detached process (its own session, stdio ignored), then exits. Claude Code's exit is never held up, and the background run survives it.

## The background run

1. Takes the lock (`lock` in the state dir), created atomically, so of any number of runs started at once exactly one gets it. If another run holds it, it logs `skipped: locked` and stops. A lock whose process is gone, or that is older than 10 minutes, is stale and is taken over atomically. Then it removes temporary worktrees left by runs that were killed, and their `.git/worktrees` entries. SIGTERM, SIGHUP and the 9-minute watchdog remove the run's own worktree and release the lock before it exits.
2. Runs `capture --auto` (with the transcript when transcript capture is in effect), which adds new candidates to your private inbox.
3. Runs `promote --auto` (see [promote.md](promote.md)): at most once every `promote.minIntervalHours`, it opens or updates your draft pull request.
4. Appends one line to `log.jsonl` (`ts`, `event`, `captured`, `promoted`, `promote`, `error`). The log never contains learning text.
5. Releases the lock. The whole run is capped at 9 minutes, and it runs at low CPU priority.

Errors are written to the log, never to your terminal. `npx @samthebuilder/agentlore status` shows the last run, and why auto-promote is not running when it is not (paused, turned off, `.agentlore/` not on the base branch yet, `gh` not found, or a failed run).

## Optional: the git post-commit hook

Set `"hooks": { "gitPostCommit": true }` in `.agentlore/config.json` to also run the background job after each commit, which catches learnings from tools without session hooks (Cursor, Codex). The next session start installs `.git/hooks/post-commit`:

- An existing post-commit hook is kept: it is renamed to `post-commit.agentlore-prev` and still runs first, with its exit status preserved.
- The hook starts agentlore in the background, so `git commit` returns immediately.
- It is not installed when `core.hooksPath` is set (husky, lefthook and similar tools); those hooks belong to that tool.
- Setting `gitPostCommit` back to `false` removes it at the next session start and restores the previous hook. `agentlore uninstall` removes it too.

## Where things live

| What | Where |
|---|---|
| Hook entries | `.claude/settings.json` (shared) |
| Inbox, state, log, notice, lock | `$AGENTLORE_HOME/state/<repo-key>/` (default `~/.agentlore`; mode 700, files 600; `agentlore status --json` prints the path) |
| Temporary worktree during promote | `<state dir>/wt-<time>-<pid>/`, removed after every run |
| post-commit hook | `.git/hooks/post-commit` (+ `post-commit.agentlore-prev`) |

## Pausing and uninstalling

- **Yourself only:** `npx @samthebuilder/agentlore pause` stops the background runs for you in this repository; your agent still gets the team context at session start. `npx @samthebuilder/agentlore resume` turns them back on. See [pause.md](pause.md).
- **Stop opening pull requests (whole team):** set `"promote": { "auto": false }` in `.agentlore/config.json` and commit it. Capture still fills each developer's local inbox; `npx @samthebuilder/agentlore promote` still works by hand.
- **Uninstall (whole team):** `npx @samthebuilder/agentlore uninstall` removes the hook entries, the workflow, the generated blocks and this clone's post-commit hook; commit the result. The post-commit hook lives in each clone's `.git/hooks`, so if you used it, set `hooks.gitPostCommit` to `false` first and let each developer's next session start remove it, or have each developer run `agentlore uninstall` (or delete `.git/hooks/post-commit` and rename `post-commit.agentlore-prev` back). See [uninstall.md](uninstall.md).
- **Remove local data:** `agentlore uninstall --purge`, or delete the state dir shown by `npx @samthebuilder/agentlore status --json`.
