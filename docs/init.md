# agentlore init

Sets agentlore up in a repository. Run it once, commit the result, and push. After that, nobody needs to run anything:
the Claude Code hooks capture learnings in the background, open a draft pull request for review, and every agent
session picks up the merged rules.

## Usage

```
npx agentlore init [--targets claude,agents,...] [--import] [--no-hooks] [--no-ci] [--json]
```

| Flag | Effect |
|---|---|
| `--targets <list>` | Instruction files to write, comma-separated: `claude`, `agents`, `cursor`, `copilot`, `windsurf`. Without it, init detects them (see below). On a later run it replaces the `targets` in `.agentlore/config.json`. Both `--targets a,b` and `--targets=a,b` work. |
| `--import` | Turns the top-level bullet lines of an existing `CLAUDE.md` and `AGENTS.md` into rule files (see below). |
| `--no-hooks` | Leaves `.claude/settings.json` alone. |
| `--no-ci` | Leaves `.github/workflows/agentlore.yml` alone. |
| `--json` | Prints the result as JSON instead of the summary. |

Run it from anywhere inside the repository. Outside a git repository it exits with code 2.

Output is at most four lines, for example:

```
agentlore: set up for claude, agents
wrote .agentlore/, .claude/settings.json, .github/workflows/agentlore.yml, CLAUDE.md, AGENTS.md
next: commit these files and push; everything else is automatic
```

Exit codes: 0 done (including "nothing to change"), 2 usage error, not a git repository, or a settings or config file
that is not valid JSON.

## What it does

1. **Targets.** Without `--targets`, init picks targets from what the repository already has: `CLAUDE.md` or `.claude/`
   gives `claude`, `AGENTS.md` gives `agents`, `.cursor/` gives `cursor`, `.github/copilot-instructions.md` gives
   `copilot`, `.windsurf/` gives `windsurf`. With none of these it uses `claude` and `agents`.
2. **`.agentlore/`.** Creates `config.json` with `version`, `targets` and only the settings that differ from the
   defaults. Today that is `promote.base` when the default branch is not `main` (taken from `origin/HEAD`, else a
   local `main` or `master`). It also creates `rules/` and `decisions/` (each with a `.gitkeep` so git keeps them) and a
   short `README.md`. An existing `config.json` is never rewritten, except for `targets` when you pass `--targets`.
3. **Claude Code hooks.** Adds two entries to `.claude/settings.json`, the shared project settings file:

   ```json
   {
     "hooks": {
       "SessionStart": [{ "hooks": [{ "type": "command", "command": "npx -y agentlore@<version> hook session-start 2>/dev/null || true", "timeout": 15 }] }],
       "SessionEnd": [{ "hooks": [{ "type": "command", "command": "npx -y agentlore@<version> hook session-end 2>/dev/null || true", "timeout": 15 }] }]
     }
   }
   ```

   The groups have no `matcher`, so they run on every session start (startup, resume, clear, compact) and every
   session end. `timeout` is in seconds. Claude Code gives all SessionEnd hooks a shared budget of 1.5 seconds; a
   per-hook `timeout` raises that budget, up to 60 seconds, so the 15 leaves time for `npx` to resolve the package.
   The `session-end` hook only starts a detached background process and returns.

   `2>/dev/null || true` keeps the hook silent and successful when `npx` cannot run (offline); stdout, where
   SessionStart answers, is untouched.

   init edits only its own entries, as text: every other byte of the file stays as you wrote it (indentation, CRLF
   line endings, number spellings, empty lists, key order). If it cannot add its entries that way, it stops and asks
   you to add them by hand. init recognizes its own entries by a command containing `agentlore hook` (with or without
   a `@<version>` pin), so a second run adds nothing. An entry init installed earlier (any older version or shape) is
   updated to the current command; one that pins a newer agentlore is left alone, and so is an entry you customized
   in any other way, apart from moving an older `agentlore@x.y.z` pin forward. Nothing is written through a symlink
   that leaves the repository. If `.claude/settings.json` is not valid
   JSON, init stops before writing anything and tells you to fix the file or use `--no-hooks`. If the file is
   git-ignored, init warns that teammates won't get the hooks.
4. **CI.** Installs `.github/workflows/agentlore.yml`. On pull requests that touch `.agentlore/**` or a target file, it
   runs `agentlore lint` and then `agentlore compile --check`. Every Monday, and when started by hand
   (`workflow_dispatch`), it runs `agentlore prune --issue`, which opens or updates one review issue. The workflow is
   read-only (`contents: read`), and only the weekly job gets `issues: write`. `actions/checkout` and
   `actions/setup-node` are pinned to full commit SHAs, and the agentlore version is pinned too. If the file already
   exists, init only moves its `agentlore@x.y.z` pins forward; your other edits stay.
5. **`--import`.** Reads `CLAUDE.md` and `AGENTS.md` and turns each top-level bullet line (`-`, `*` or `+` at the start
   of a line, plus its wrapped continuation lines) into `.agentlore/rules/<id>.md`. The rule's title is the first
   sentence and its body is the rest. It gets `status: approved`, `scope: ["**"]`, `seen: 1` and `origin: import`.
   Import skips:
   - lines inside the agentlore block or a code fence;
   - nested bullets, task checkboxes, bare links and `@file` imports;
   - bullets the team already has (same fingerprint, or at least 80% word overlap);
   - bullets in which the scrubber finds a secret or an email address, or that are longer than 600 characters.
     init reports how many it skipped this way.

   The original lines stay in place. Once the rules are in the generated block you can delete them by hand.
6. **Compile.** Runs [`agentlore compile`](compile.md) so every target file has the team block.

Running init again is safe. When nothing needs to change it prints one line and writes nothing.

## Files it touches

| File | Change |
|---|---|
| `.agentlore/config.json`, `README.md`, `rules/.gitkeep`, `decisions/.gitkeep` | created if missing |
| `.agentlore/rules/*.md` | created by `--import` only |
| `.claude/settings.json` | two hook entries merged in (unless `--no-hooks`) |
| `.github/workflows/agentlore.yml` | created, or its agentlore pins moved forward (unless `--no-ci`) |
| `CLAUDE.md`, `AGENTS.md`, `.cursor/rules/agentlore*.mdc`, `.github/copilot-instructions.md`, `.windsurf/rules/agentlore.md` | the generated block, per target (see [compile](compile.md)) |

init writes nothing outside the repository.

## Undo

- Before committing, run `git status` to see the changes, then `git restore` the changed files and `git clean` the new
  ones.
- After committing:
  - remove the two hook entries whose command contains `agentlore hook` from `.claude/settings.json`;
  - delete `.github/workflows/agentlore.yml` and `.agentlore/`;
  - delete the lines from `<!-- agentlore:begin -->` to `<!-- agentlore:end -->` in `CLAUDE.md`, `AGENTS.md` and
    `.github/copilot-instructions.md`;
  - delete `.cursor/rules/agentlore*.mdc` and `.windsurf/rules/agentlore.md`.

  Text outside the markers was never changed.
- Local state lives in `~/.agentlore/state/` (or `$AGENTLORE_HOME/state/`); delete the folder for this repository to clear
  your private inbox.
