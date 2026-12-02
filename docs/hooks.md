# Hooks: the autonomous loop

After `npx teamctx init`, nobody has to run teamctx by hand. Two Claude Code hooks (and, optionally, a git hook) do the work:

```
session starts ──> teamctx hook session-start   (reads only; tells the agent about newer team rules or conflicts)
session ends   ──> teamctx hook session-end     (starts a detached background run, returns at once)
                     └─> teamctx background: lock -> capture --auto -> promote --auto -> log -> unlock
git commit     ──> .git/hooks/post-commit       (optional; same background run)
```

Every hook exits 0, prints nothing on stderr, never blocks a session, and never touches your working tree or current branch.

Loop guards: `hook` and `background` exit at once when `TEAMCTX_NESTED` is set (the transcript extractor sets it for its nested `claude -p`), and `hook` also when `TEAMCTX_BACKGROUND` is set (everything the background run starts inherits it). teamctx's own commits run with git hooks disabled.

## What init installs

`init` merges these entries into `.claude/settings.json` (shared with the team, committed):

```json
{ "hooks": {
  "SessionStart": [{ "hooks": [{ "type": "command", "command": "npx -y teamctx@<version> hook session-start", "timeout": 15 }] }],
  "SessionEnd":   [{ "hooks": [{ "type": "command", "command": "npx -y teamctx@<version> hook session-end", "timeout": 15 }] }]
} }
```

The `timeout` matters for SessionEnd: Claude Code gives SessionEnd hooks 1.5 seconds by default, and a per-hook `timeout` raises that budget. The hook itself returns in tens of milliseconds; the headroom covers `npx` startup.

## session-start

Claude Code sends a JSON payload on stdin (`session_id`, `transcript_path`, `cwd`, `hook_event_name: "SessionStart"`, `source`: `startup`, `resume`, `clear`, `compact` or `fork`). teamctx reads it with a 200 ms timeout. Empty or invalid input is fine. It uses `cwd` to find the repo and does nothing in a repo without `.teamctx/config.json`.

It does not write to the working tree. It checks whether the generated files (CLAUDE.md, AGENTS.md, ...) are behind `.teamctx/`, as with `teamctx compile --check`. If they are, for example after a pull that brought new rules, it gives the agent the freshly rendered team block instead of rewriting files:

```json
{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"teamctx: the team context below is newer than your local CLAUDE.md\n# Team context\n..."}}
```

The block is capped to `budget.maxLines`. Conflicts between your local instructions (CLAUDE.local.md, memory, local Cursor rules) and team rules, found by `teamctx drift` (`conflictsForSession`), go into the same `additionalContext`: a "teamctx: your local instructions conflict with team rules" line, then up to 3 conflicts, each prefixed with `teamctx: `, for example `teamctx: CLAUDE.local.md:1 "Always use npm" contradicts team rule "Use pnpm, not npm" (.teamctx/rules/use-pnpm.md)`. When everything is current and nothing conflicts, the hook prints nothing. It finishes well within 1.5 s; a slow conflict check is skipped rather than waited for.

Run `npx teamctx compile` when you want the files on disk updated.

## session-end

The payload carries `transcript_path`, `cwd` and `reason` (`clear`, `resume`, `logout`, `prompt_input_exit` or `other`). The hook starts `teamctx background --event session-end --cwd <repo> [--transcript <path>]` as a detached process (its own session, stdio ignored), then exits. Claude Code's exit is never held up, and the background run survives it.

## The background run

1. Takes the lock (`lock` in the state dir). If another run holds it, it logs `skipped: locked` and stops. A lock older than 10 minutes counts as stale.
2. Runs `capture --auto` (with the transcript when `capture.transcripts` is on), which adds new candidates to your private inbox.
3. Runs `promote --auto` (see [promote.md](promote.md)): at most once every `promote.minIntervalHours`, it opens or refreshes your draft PR.
4. Appends one line to `log.jsonl` (`ts`, `event`, `captured`, `promoted`, `promote`, `error`). The log never contains learning text.
5. Releases the lock. The whole run is capped at 9 minutes, and it runs at low CPU priority.

Errors are written to the log, never to your terminal. `npx teamctx status` shows the last run and its error, if any.

## Optional: the git post-commit hook

Set `"hooks": { "gitPostCommit": true }` in `.teamctx/config.json` to also run the background job after each commit, which catches learnings from tools without session hooks (Cursor, Codex). The next session start installs `.git/hooks/post-commit`:

- An existing post-commit hook is kept: it is renamed to `post-commit.teamctx-prev` and still runs first, with its exit status preserved.
- The hook starts teamctx in the background, so `git commit` returns immediately.
- It is not installed when `core.hooksPath` is set (husky, lefthook and similar tools); those hooks belong to that tool.
- Setting `gitPostCommit` back to `false` removes it at the next session start and restores the previous hook.

teamctx's own commits (in its temporary worktree) run with git hooks disabled, so they never trigger it.

## Where things live

| What | Where |
|---|---|
| Hook entries | `.claude/settings.json` (shared) |
| Inbox, state, log, lock | `$TEAMCTX_HOME/state/<repo-key>/` (default `~/.teamctx`; mode 700, files 600; `teamctx status --json` prints the path) |
| Temporary worktree during promote | `<state dir>/wt-<time>-<pid>/`, removed after every run |
| post-commit hook | `.git/hooks/post-commit` (+ `post-commit.teamctx-prev`) |

## Pausing and uninstalling

- **Stop opening PRs (whole team):** set `"promote": { "auto": false }` in `.teamctx/config.json` and commit it. Capture still fills your local inbox; `npx teamctx promote` still works by hand.
- **Turn hooks off for yourself only:** add `"disableAllHooks": true` to `.claude/settings.local.json` (not committed). This turns off all Claude Code hooks in this project, not only teamctx's.
- **Uninstall the hooks (whole team):** delete the two `teamctx hook` entries from `.claude/settings.json` and commit. If you used the post-commit hook, it lives in each clone's `.git/hooks`: either set `hooks.gitPostCommit` to `false` first (each developer's next session start removes it), or delete `.git/hooks/post-commit` by hand and rename `post-commit.teamctx-prev` back if it exists.
- **Remove local data:** delete the state dir shown by `npx teamctx status --json`.
