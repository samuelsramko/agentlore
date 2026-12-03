# agentlore init

Sets agentlore up in a repository. Run it once, commit the result on a branch, and merge it through a pull request.
After that, nobody needs to run anything: the Claude Code hooks capture learnings in the background and open a draft
pull request for review, the workflow regenerates the instruction files after each merge, and every agent session
picks up the merged rules.

## Usage

```
npx @samthebuilder/agentlore init [--targets claude,agents,...] [--import [--remove-originals]] [--no-hooks] [--no-ci] [--ci] [--json]
```

| Flag | Effect |
|---|---|
| `--targets <list>` | Instruction files to write, comma-separated: `claude`, `agents`, `cursor`, `copilot`, `windsurf`. Without it, init detects them (see below). On a later run it replaces the `targets` in `.agentlore/config.json`. Both `--targets a,b` and `--targets=a,b` work. |
| `--import` | Turns the top-level bullet lines of an existing `CLAUDE.md` and `AGENTS.md` into rule files (see below). |
| `--remove-originals` | Also deletes the bullet lines that are imported rules now. Implies `--import`. |
| `--no-hooks` | Leaves `.claude/settings.json` alone. |
| `--no-ci` | Leaves `.github/workflows/agentlore.yml` alone. |
| `--ci` | Adds the workflow even when `origin` is on a known non-GitHub host. |
| `--json` | Prints the result as JSON instead of the summary. |

Run it from anywhere inside the repository. Outside a git repository it exits with code 2. An unknown flag exits 2 and
prints the usage.

Output is at most seven lines, for example:

```
agentlore: set up for claude, agents
wrote .agentlore/, .claude/settings.json, .github/workflows/agentlore.yml, CLAUDE.md, AGENTS.md
when a Claude Code session ends, agentlore opens or updates a draft pull request with what your agent learned (at most once a day)
preview it: npx @samthebuilder/agentlore promote --dry-run; opt out for yourself: npx @samthebuilder/agentlore pause
CI: turn on "Allow GitHub Actions to create and approve pull requests" (Settings > Actions > General) or add an AGENTLORE_TOKEN secret, so the workflow can update the instruction files after merges
next: commit these files on a branch and open a pull request into main; once it merges, the rest is automatic
```

The two pull request lines appear on a fresh setup with the hooks and auto-promote on. The `CI:` line appears when init
creates the workflow (see [ci.md](ci.md#the-github-setting)). With `--import`, a line says how many rules it imported.
Without the workflow (`--no-ci`, or an origin on another host) the last line ends with "there is no CI workflow, so after
merges that change .agentlore/ run npx @samthebuilder/agentlore compile and commit" instead of "the rest is
automatic".

Warnings go to stderr:

- `gh` (the GitHub CLI) is not on PATH, so the background runs cannot open pull requests. Shown when the hooks and
  auto-promote are on and `origin` is not on a known non-GitHub host; `--json` reports it as `gh`.
- `.claude/settings.json` is git-ignored, so teammates won't get the hooks.
- The hooks are installed but the `claude` target is off (you passed `--targets` without `claude`), so Claude Code never
  loads the team rules.
- `origin` is not on GitHub, so the workflow was skipped (use `--ci` to add it anyway).

Exit codes: 0 done (including "nothing to change"), 2 usage error, not a git repository, a settings or config file
that is not valid JSON, or a file init would write through a symlink that leaves the repository.

## What it does

1. **Targets.** Without `--targets`, init picks targets from what the repository already has: `CLAUDE.md` or `.claude/`
   gives `claude`, `AGENTS.md` gives `agents`, `.cursor/` gives `cursor`, `.github/copilot-instructions.md` gives
   `copilot`, `.windsurf/` gives `windsurf`. With none of these it uses `claude` and `agents`. When it installs the
   hooks and the detected targets lack `claude`, it adds `claude`: the hooks are for Claude Code, which reads
   CLAUDE.md, not AGENTS.md. The first output line says so.
2. **`.agentlore/`.** Creates `config.json` with `version`, `targets` and only the settings that differ from the
   defaults. Today that is `promote.base` when the default branch is not `main` (taken from `origin/HEAD`, else a
   local `main` or `master`). It also creates `rules/` and `decisions/` (each with a `.gitkeep`) and a short
   `README.md` that says how to change a rule: edit or delete its file in a pull request; the workflow regenerates
   the instruction files after the merge. An existing `config.json` is never rewritten, except for `targets` when you
   pass `--targets`.
3. **Claude Code hooks.** Adds two entries to `.claude/settings.json`, the shared project settings file:

   ```json
   {
     "hooks": {
       "SessionStart": [{ "hooks": [{ "type": "command", "command": "npx -y @samthebuilder/agentlore@<version> hook session-start 2>/dev/null || true", "timeout": 15 }] }],
       "SessionEnd": [{ "hooks": [{ "type": "command", "command": "npx -y @samthebuilder/agentlore@<version> hook session-end 2>/dev/null || true", "timeout": 15 }] }]
     }
   }
   ```

   When `package.json` lists `@samthebuilder/agentlore` as a dependency or devDependency
   (`npm i -D @samthebuilder/agentlore`), the command runs the installed binary first and falls back to the pinned
   `npx`:

   ```sh
   if [ -x "$CLAUDE_PROJECT_DIR/node_modules/.bin/agentlore" ]; then "$CLAUDE_PROJECT_DIR/node_modules/.bin/agentlore" hook session-start; else npx -y @samthebuilder/agentlore@<version> hook session-start; fi 2>/dev/null || true
   ```

   That takes about 50 ms instead of a few hundred for `npx`. Run init again after you add or remove the
   dependency; it switches the commands. See [hooks.md](hooks.md) for what the hooks do and cost.

   The groups have no `matcher`, so they run on every session start (startup, resume, clear, compact) and every
   session end. `timeout` is in seconds. Claude Code gives all SessionEnd hooks a shared budget of 1.5 seconds; a
   per-hook `timeout` raises that budget, so the 15 leaves time for `npx` to resolve the package. The `session-end`
   hook only starts a detached background process and returns. `2>/dev/null || true` keeps the hook silent and
   successful when `npx` cannot run (offline); stdout, where SessionStart answers, is untouched.

   init edits only its own entries, as text: every other byte of the file stays as you wrote it (indentation, CRLF
   line endings, number spellings, empty lists, key order). If it cannot add its entries that way, it stops and asks
   you to add them by hand. It recognizes its own entries by a command containing `agentlore hook` (with or without
   a version pin), so a second run adds nothing. An entry init installed earlier (any older version or shape) is
   updated to the current command; one that pins a newer agentlore is left alone, and so is an entry you customized,
   apart from moving an older `@samthebuilder/agentlore@x.y.z` pin forward. If `.claude/settings.json` is not valid
   JSON, init stops before writing anything and tells you to fix the file or use `--no-hooks`.
4. **The workflow.** Installs `.github/workflows/agentlore.yml` (shown in full in [ci.md](ci.md)): a `check` job on
   pull requests, a `compile` job after merges to the default branch that opens one pull request with the regenerated
   instruction files, and a weekly `review` job. When `origin` is on GitLab, Bitbucket, Codeberg, Gitea, Forgejo,
   SourceHut or Azure DevOps, init skips it, unless you pass `--ci`. If the file already exists, init only moves its
   `@samthebuilder/agentlore@x.y.z` pins forward; your other edits stay. The `compile` job needs a GitHub setting or
   a secret; init prints the `CI:` line about it when it creates the file.
5. **`--import`.** Reads `CLAUDE.md` and `AGENTS.md` and turns each top-level bullet line (`-`, `*` or `+` at the start
   of a line, plus its wrapped continuation lines) into `.agentlore/rules/<id>.md`. The rule's title is the first
   sentence and its body is the rest. A single sentence written as "Do X - why" becomes the title "Do X" and the body
   "Why.". The id is at most 48 characters, cut at a word, without examples ("e.g. ..."), asides in parentheses and
   code backticks, and never ends on a word like "the" or "of". Each rule gets `status: approved`, `scope: ["**"]`,
   `seen: 1` and `origin: import`. Import skips:
   - lines inside the agentlore block or a code fence;
   - nested bullets, task checkboxes, bare links and `@file` imports;
   - bullets the team already has (same fingerprint, at least 80% word overlap, or a near-identical title);
   - bullets in which the scrubber finds a secret or an email address, or that are longer than 600 characters.
     init reports how many it skipped this way.

   Without `--remove-originals` the original lines stay, and init prints the command that deletes them. With it,
   init deletes exactly the bullet lines that are imported rules now, including those from an earlier plain
   `--import`. A bullet followed by nested lines stays, and init reports it for you to delete by hand.
6. **Compile.** Runs [`agentlore compile`](compile.md) so every target file has the team block.

Running init again is safe. When nothing needs to change it prints one line and writes nothing. Nothing is written
through a symlink that leaves the repository.

## Files it touches

| File | Change |
|---|---|
| `.agentlore/config.json`, `README.md`, `rules/.gitkeep`, `decisions/.gitkeep` | created if missing |
| `.agentlore/rules/*.md` | created by `--import` only |
| `CLAUDE.md`, `AGENTS.md` (outside the block) | imported bullet lines deleted by `--remove-originals` only |
| `.claude/settings.json` | two hook entries merged in (unless `--no-hooks`) |
| `.github/workflows/agentlore.yml` | created, or its agentlore pins moved forward (unless `--no-ci`) |
| `CLAUDE.md`, `AGENTS.md`, `.cursor/rules/agentlore*.mdc`, `.github/copilot-instructions.md`, `.windsurf/rules/agentlore.md` | the generated block, per target (see [compile](compile.md)) |

init writes nothing outside the repository.

## Undo

- Before committing, run `git status` to see the changes, then `git restore` the changed files and `git clean` the new
  ones.
- After committing, run [`agentlore uninstall`](uninstall.md). It removes the hooks, the workflow, the generated
  blocks and files, and keeps `.agentlore/` unless you pass `--purge`.
