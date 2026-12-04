# agentlore prune

Keeps the shared context small and current. Every rule costs context in every session, and a rule about code
that no longer exists teaches agents the wrong thing.

## Usage

```
agentlore prune [--json]                  report only
agentlore prune --write --in-place        delete expired and duplicate rules here, then recompile
agentlore prune --write --pr | --pr       the same on a branch with a pull request; your checkout is not touched
agentlore prune --issue                   open or update the weekly review issue (CI)
```

Report mode changes nothing and exits 0 whether or not there is something to prune, so the weekly CI job only
fails when it cannot run. `--json` prints the report (`expired`, `duplicates`, `stale`, `superseded`,
`lowSignal`, `total`, `deletable`), plus `deleted` and `compiled` with `--in-place` and `issue` with `--issue`.

## What it reports

| Item | Why | Deleted by `--write`? |
|---|---|---|
| Expired rules | past `expires`; they no longer compile, the file is dead weight | yes |
| Duplicates | two rules with similarity >= 0.8, or with near-identical titles and the same scope; one is enough | yes, the lower-ranked one |
| Stale refs | a live rule or decision depends on a file or symbol that is gone | no, a person must update it |
| Superseded decisions still in use | listed in an accepted decision's `supersedes` but still `accepted` (so it still compiles), or `superseded` but still mentioned by an active rule or accepted decision | no |
| Low-signal rules | `seen: 1` and no other developer's confirmation, no `refs`, and not created or updated for more than `prune.expireDays` (default 180) days | no |

Duplicates keep the approved rule over a proposed one, then the higher `seen` (more developers' agents learned
it; confirmations count), then the older `created`. Only rules that are near-identical to a kept rule are dropped, so a chain of
similar rules never loses its distinct ends. In `--json`, each duplicate has a `reason`: `text` (similar title and
body) or `title` (near-identical title, see [capture.md](capture.md#duplicates)). Both measures compare words, not
meaning, so review what `--write` deletes.

A superseded decision counts as mentioned when a rule or decision names its file, `decisions/<id>`, or
"decision <id>" / "ADR <id>". The decision that supersedes it does not count.

Fix for the items that are not deleted: update or delete the stale rule, set the old decision's status to
`superseded` and point the rule at the new decision, and either give a low-signal rule `refs` and an `expires`
date or delete it.

## --write --in-place

Deletes the expired and duplicate rule files with their confirmations (`.agentlore/confirmations/rules/<id>/`),
recompiles every target, and prints what it did:

```
deleted     old-flag (expired)
deleted     pnpm-installs (duplicate of use-pnpm)
agentlore prune: deleted 2 rules; recompiled CLAUDE.md, AGENTS.md
```

Review the diff, commit it and open a pull request; merging it is the approval.

## --pr

`--pr` (and `--write` without `--in-place`) makes the same deletions on a branch and opens a pull request, through
the machinery promote uses (`withTempWorktree` in `src/git.js`): fetch `origin/<base>`, delete the expired and
duplicate rules in a temporary worktree under the state dir, commit only `.agentlore/`, push
`agentlore/prune-<YYYYMMDD-HHmm>` and run `gh pr create --draft --label agentlore`. Like every agentlore pull request,
it does not include the instruction files: the workflow regenerates them after the merge. The rules are judged on
`origin/<base>`, not on your checkout, which is never touched. The PR body lists the ids, reasons and paths, never
rule text.

An open prune PR of yours is reused: new deletions are added to its branch, and a run with nothing new reports
"nothing to delete". Without `gh` the branch is pushed and a compare URL printed; without an `origin` remote the
commit goes to a local branch. `--pr` and `--in-place` together are a usage error (exit 2).

## --issue

For the weekly CI job (`mode: review`). Finds an open issue titled exactly "agentlore: weekly context review" with
`gh issue list --search "agentlore: weekly context review in:title" --state open`, then updates its body with
`gh issue edit <n> --body-file -`, or creates it with `gh issue create`. When there is nothing to report and no
issue is open, it creates nothing. The body lists ids, paths and dates only, never rule text.

When `gh` is not installed or neither `GH_TOKEN` nor `GITHUB_TOKEN` is set, it skips quietly and writes the
Markdown report to stdout, so the CI log still has it. When a `gh` call fails, it prints which one and exits 2.
The installed workflow grants `issues: write` for this.
