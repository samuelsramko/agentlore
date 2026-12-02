# promote: from your inbox to a reviewed team rule

`agentlore promote` turns the learnings in your private inbox into a draft pull request. Merging the PR is the approval: the rules land in `.agentlore/` and every agent's instruction file. Normally the [SessionEnd hook](hooks.md) runs it for you (`promote --auto`); you only run it by hand to see or force a promotion.

```
agentlore promote             promote now (ignores the interval)
agentlore promote --dry-run   show what would happen; writes nothing
agentlore promote --json      machine-readable result
agentlore promote --auto      what the hook runs: silent, respects promote.auto and minIntervalHours
```

## What happens

1. **Pick candidates.** Inbox entries (`$AGENTLORE_HOME/state/<repo-key>/inbox/`) that were not promoted before.
2. **Find your open PR.** Each developer has at most one open agentlore PR. `gh pr list --author @me` finds it (branch `agentlore/<your-name>-<YYYYMMDD-HHmm>`); if there is one, the new learnings go on that branch instead of a new PR. A PR holds at most `promote.maxPerPr` learnings (default 15): when yours is full, nothing is added and your learnings wait in the inbox until it is merged or closed.
3. **Work in a temporary worktree.** `git fetch origin <base>`, then `git worktree add --detach <state dir>/wt-...` at `origin/<base>` (or at the open PR's branch, merged with `origin/<base>` so it stays mergeable; conflicts in generated files are resolved by recompiling, any other conflict is left to the reviewer). Your checkout, index, current branch and stash are never touched, and no local branch is created.
4. **Pick at most the room left** (`maxPerPr` minus what the open PR already holds), by: `seen` across authors first (a learning that confirms an existing rule counts as that rule's `seen` + 1), then the most recently captured, then the shortest. Learnings that are already team rules with you as an author just leave the inbox. The rest stay in the inbox for the next run, and the PR body says how many are waiting.
5. **Merge the learnings.**
   - A learning that matches an existing rule (same fingerprint, or word similarity of at least 0.8) adds you to `authors` and increments `seen`.
   - Anything new becomes `.agentlore/rules/<id>.md` (`status: approved`, `seen: 1`, `origin: <tool> <source>`) or, for decisions, `.agentlore/decisions/<NNNN>-<slug>.md` with the next number and `status: proposed`.
   - Every learning is scrubbed again before it is written.
6. **Compile** the team block into the configured targets inside the worktree.
7. **Commit and push** (`agentlore: N learnings from <you>`) to `origin/<branch>`. agentlore's commits skip your git hooks (`core.hooksPath` is pointed nowhere), never prompt for credentials, and, when unattended, are not signed.
8. **Open the PR**: `gh pr create --draft --label agentlore` with the title `agentlore: N learnings from <you>`. Before that, `gh label create agentlore --force` makes sure the label exists. The body has a table of the items, each with its origin tool and source, then "Merge = approve. Edit or delete files in this PR to change them." and how to turn auto-promote off. If the create still fails, it is retried once without `--label`. When updating an open PR instead, agentlore retitles it with the new total, updates the "waiting" line in its body, and comments with the added items.
9. **Clean up.** The worktree is removed in every case (success, failure, crash recovery on the next run). Promoted candidates leave the inbox; `state.json` records their fingerprints, `lastPromote` and `openPr`.

Steps 3 and 6 to 9 are shared with `agentlore prune --pr`: `withTempWorktree` and `openOrUpdatePr` in `src/git.js`.

Without `gh`, or when `gh` cannot create the PR, the branch is still pushed and promote prints a compare URL to open the PR yourself. Without an `origin` remote, a manual promote commits to a local branch `agentlore/<you>-...` and prints its name.

## --auto (the hook)

`promote --auto` prints nothing, always exits 0, and does nothing unless all of these hold:

- `promote.auto` is `true` (the default),
- at least `promote.minIntervalHours` (default 24) have passed since the last promote,
- the last failed attempt was more than an hour ago, and your open PR was not found full within the interval,
- the repo has an `origin` remote and `gh` is installed (it never creates local-only branches or orphan branches without a PR),
- `origin/<base>` already has `.agentlore/config.json` (agentlore is set up for the team).

Errors are written to `log.jsonl`; `npx agentlore status` shows them.

## Configuration (`.agentlore/config.json`)

```json
"promote": {
  "auto": true,              // false: hooks never open PRs; manual promote still works
  "minIntervalHours": 24,    // at most one automatic promote per interval
  "base": "main",            // base branch; if origin has no such branch, origin/HEAD is used
  "branchPrefix": "agentlore/",
  "draft": true,
  "labels": ["agentlore"],
  "maxPerPr": 15             // at most this many learnings per PR; the rest wait for the next one
}
```

## Pausing

- **Whole team:** set `"promote": { "auto": false }` and commit it. Learnings keep collecting in each developer's private inbox; nothing leaves the machine until someone runs `npx agentlore promote`.
- **Yourself only:** turn the hooks off for yourself (see [hooks.md](hooks.md#pausing-and-uninstalling)).
- **One learning:** delete its file from the PR, or close the PR. A closed PR's learnings are not proposed again.

## Where things are written

| What | Where |
|---|---|
| Branch with the changes | `origin/agentlore/<you>-<YYYYMMDD-HHmm>` |
| Pull request | your git host, via `gh` |
| Temporary worktree | `<state dir>/wt-<time>-<pid>/`, always removed |
| Inbox and state | `$AGENTLORE_HOME/state/<repo-key>/` (mode 700) |
| Your checkout | never written |
