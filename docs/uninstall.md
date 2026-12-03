# agentlore uninstall

Removes what `init` and `compile` set up in the repository. Your rules and decisions in `.agentlore/` stay unless you
pass `--purge`. Run it on a branch, review the diff and merge it like any other change.

## Usage

```
agentlore uninstall [--dry-run] [--purge] [--json]
```

| Flag | Effect |
|---|---|
| `--dry-run` | Lists what it would remove or edit; changes nothing. |
| `--purge` | Also deletes `.agentlore/` and your local inbox and state for this repository. |
| `--json` | Prints `{ dryRun, removed, edited, kept, gitHook, purged }`. |

```
$ agentlore uninstall
agentlore did edit .claude/settings.json, AGENTS.md
agentlore did remove .github/workflows/agentlore.yml, CLAUDE.md
commit the changes to finish; your rules stay in .agentlore/ (use --purge to remove them)
```

A second run prints `agentlore: nothing to uninstall`.

## What it changes

- **`.claude/settings.json`:** removes agentlore's SessionStart and SessionEnd hook entries (either command shape),
  as a text edit: every other byte stays. If it cannot do that safely, it leaves the file and tells you to remove the
  entries by hand.
- **`.github/workflows/agentlore.yml`:** deleted when it is exactly what init writes (for any version). A workflow you
  edited is left in place, with a note.
- **CLAUDE.md, AGENTS.md, `.github/copilot-instructions.md`:** removes the block between the agentlore markers, found
  the way compile finds it. Text before and after it stays, one blank line apart, with your line endings. A file that
  held only the block is deleted.
- **`.cursor/rules/agentlore*.mdc`, `.windsurf/rules/agentlore.md`:** deleted.
- **`.git/hooks/post-commit`:** agentlore's hook is removed and a hook it replaced (`post-commit.agentlore-prev`) is
  restored. This is per clone: if your team used `hooks.gitPostCommit`, set it to `false` before you uninstall, so
  each developer's next session start removes it, or have each developer run `agentlore uninstall`.

Nothing is written or deleted through a symlink that leaves the repository; such a path is left alone and reported.

Teammates stop running the hooks once they pull the change. Each developer can then delete their local state for the
repository, a folder under `~/.agentlore/state/` (while `.agentlore/` exists, `agentlore status --json` prints it as
`stateDir`).
