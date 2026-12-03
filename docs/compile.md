# agentlore compile

Writes the team's rules and decisions from `.agentlore/` into every configured agent's instruction file. You rarely
run it by hand: `init` runs it once, the workflow's `compile` job runs `compile --pr` after each merge, and the pull
request check runs `compile --check --base`. When the files on your machine are behind `.agentlore/`, the
SessionStart hook does not rewrite them; it gives Claude Code the fresh block instead (see [hooks.md](hooks.md)). Run
`compile` when you want the files on disk updated.

## Usage

```
npx @samthebuilder/agentlore compile [--check [--base <ref>]] [--pr] [--json] [--quiet]
```

| Flag | Effect |
|---|---|
| `--check` | Writes nothing. Exits 1 if any target file is out of date, and lists those files. |
| `--check --base <ref>` | For pull requests in CI. A file this change leaves as it is on `<ref>` passes even when it is behind `.agentlore/`, because it is regenerated after the merge. Only a generated block that differs from both `<ref>` and a fresh compile fails: edited by hand, or compiled from an older `.agentlore/`. |
| `--pr` | For CI after a merge. Compiles `origin/<base>` and opens or updates one pull request with only the regenerated files (see below). |
| `--json` | Prints the result object (below) instead of the summary lines. |
| `--quiet` | Prints nothing; only the exit code tells you the result. |

Output: one line per written file (`updated CLAUDE.md`, or `removed .cursor/rules/agentlore-src-api.mdc` for a scoped
Cursor file that no longer has rules), or `up to date`. With `--check`:

```
out of date: CLAUDE.md
run agentlore compile (or npx @samthebuilder/agentlore compile) and commit the result
```

With `--check --base HEAD^1` in a pull request that changes only `.agentlore/`:

```
behind .agentlore/ but unchanged from HEAD^1, so they are regenerated after the merge: CLAUDE.md
```

and, for a block edited by hand:

```
edited by hand: CLAUDE.md
the block between the agentlore markers is generated from .agentlore/: change .agentlore/ instead, or run agentlore compile and commit the result
```

When there are decisions with `status: proposed`, compile adds a line such as
`1 proposed decision is not active; set status: accepted to compile it`. When the block is longer than
`budget.maxLines` (default 200), a warning goes to stderr; compile still writes the block and exits 0, and `lint`
treats it as an error.

Exit codes:

| Code | Meaning |
|---|---|
| 0 | written, up to date, or (with `--base`) behind but not edited |
| 1 | `--check` found out-of-date files; with `--base`, a block edited by hand |
| 2 | not a git repository; no `.agentlore/` (run `npx @samthebuilder/agentlore init`); `.agentlore/config.json` is not valid JSON or has no valid targets; unknown flag; `--base` is not a commit in this clone; `--pr` could not push or open the pull request |

### JSON

```json
{
  "check": true,
  "upToDate": false,
  "targets": [{ "target": "claude", "file": "CLAUDE.md", "changed": true }],
  "outOfDate": ["CLAUDE.md"],
  "written": [],
  "lines": 12,
  "warnings": [],
  "proposed": 0
}
```

With `--base`, it also has `base`, `behind` and `edited`. With `--pr`, it is the result of the pull request step:
`status` (`current`, `closed`, `unchanged`, `created`, `updated`, `pushed` or `error`), `base`, `branch`, `files`,
`prUrl`, `compareUrl` and `error`.

## --pr: the regenerated files after a merge

Pull requests change only `.agentlore/`, so after a merge the generated files on the default branch are behind.
The workflow's `compile` job runs `agentlore compile --pr`, which:

1. fetches `origin/<base>` and compiles it in a temporary worktree under the state directory;
2. when nothing changed, closes the open regenerate pull request if there is one, and stops;
3. otherwise commits only the generated files on the branch `<branchPrefix>compile` (`agentlore/compile`), rebuilt
   from base every time and pushed with `--force-with-lease`, so it never conflicts;
4. opens one pull request (not a draft) from that branch with `gh`, or updates the open one.

It never pushes to the base branch and never touches the checkout it runs in. Without `gh`, it pushes the branch,
prints the compare URL and exits 0. When `gh` cannot open the pull request, the branch is pushed too, and it exits 2
with the error, plus a hint when GitHub does not allow Actions to create pull requests (see
[ci.md](ci.md#the-github-setting)). Without an `origin` remote it exits 2: run `agentlore compile` and commit instead.

## What it writes

Every target renders the same model. It contains the approved, unexpired rules (global rules first, sorted by id, then
scoped rules sorted by scope and id), followed by the accepted decisions in number order. Proposed rules, expired rules
and decisions that are not accepted are left out.

A rule is one line: its title, then its body. The title is left out when the body already starts with it, and
sentence starts that are common English words are capitalized. A decision is printed as
`NNNN Title: first sentence of ## Decision (.agentlore/decisions/NNNN-<slug of the title>.md)`: the path is built from
its number and title, never copied from the file name.

Rendering is defensive, because every developer's agent loads the result. Each title, body and summary becomes one
line: newlines are collapsed, control, bidi, zero-width and other hidden characters are removed, and `<!--` / `-->`
are broken up (`<! --`, `-- >`) so rule text can never open or close the block. Only scope entries that are plain
globs are rendered (see [lint.md](lint.md#schema)); a rule with no valid scope left is not rendered at all.

| Target | File | How |
|---|---|---|
| `claude` | `CLAUDE.md` | block between the markers |
| `agents` | `AGENTS.md` | block between the markers |
| `copilot` | `.github/copilot-instructions.md` | block between the markers |
| `cursor` | `.cursor/rules/agentlore.mdc` (always applied), plus one `agentlore-<scope>.mdc` with `globs` per scope | whole file |
| `windsurf` | `.windsurf/rules/agentlore.md` | whole file |

The block sits between these lines:

```
<!-- agentlore:begin -->
<!-- Generated by agentlore from .agentlore/. Edit the files there, not this block. -->
...
<!-- agentlore:end -->
```

Everything outside the markers is kept byte for byte. The block runs from the first line that is exactly the begin
marker to the last line after it that is exactly the end marker; a marker inside a line or inside a fenced code block
is not a boundary, so documentation that quotes the markers is left alone. If a file has no block yet, the block is
appended. If the file does not exist, it is created with only the block. Whole-file targets belong to agentlore.
compile deletes stale `agentlore-*.mdc` files and leaves other files in `.cursor/rules/` alone.

A target that is a symlink inside the repository (say `CLAUDE.md -> AGENTS.md`) is written at its target and stays a
symlink. compile refuses to write through a symlink that leaves the repository.

compile is deterministic, so running it twice changes nothing. It depends only on `.agentlore/` and the current date,
because rules with a past `expires` date drop out.

## Undo

compile only changes the generated block or the whole-file targets above. To undo a run, `git restore` those files.
To remove agentlore from a file for good, run [`agentlore uninstall`](uninstall.md), or delete the lines from
`<!-- agentlore:begin -->` to `<!-- agentlore:end -->` and remove the target from `targets` in
`.agentlore/config.json`; otherwise the next compile adds the block again.
