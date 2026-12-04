# agentlore promote

`agentlore promote` turns the learnings in your private inbox into a draft pull request that changes only
`.agentlore/`. Merging it is the approval. After the merge, the workflow regenerates CLAUDE.md, AGENTS.md and the other
instruction files in one separate pull request. Normally the [SessionEnd hook](hooks.md) runs promote for you
(`promote --auto`); you run it by hand to preview or to force a promotion.

```
agentlore promote                       promote now (ignores the interval)
agentlore promote --dry-run             show what would happen; writes and pushes nothing
agentlore promote --dry-run --verbose   also print the scrubbed text of each new learning: what would leave this machine
agentlore promote --json                machine-readable result
agentlore promote --auto                what the hook runs: silent, respects promote.auto and minIntervalHours
```

For example:

```
$ agentlore promote --dry-run --verbose
agentlore: would promote 2 learnings from Alice Example on a new branch agentlore/alice-example-20261203-0803 (base main)
  new rule                 Migrations need a down step  (.agentlore/rules/migrations-need-a-down-step.md)
      Every migration in db/migrations must include a down step that reverses it. When writing or reviewing a migration, check the down step.
  new decision             Payments go through the ledger  (.agentlore/decisions/0001-payments-go-through-the-ledger.md)
      We decided that all payment writes go through the ledger service.
  dry run: nothing was written
```

A learning that matches an existing rule shows `seen +1` and the confirmation file it adds; with `--verbose` it says
that only your name is added and its text stays on your machine.

## What happens

1. **Pick candidates.** Inbox entries (`$AGENTLORE_HOME/state/<repo-key>/inbox/`) that were not promoted before.
2. **Find your open pull request.** Each developer has at most one open agentlore pull request.
   `gh pr list --author @me` finds it (branch `agentlore/<your-name>-<YYYYMMDD-HHmm>`); new learnings go on its branch
   instead of a new one. Without a working `gh`, promote reuses the branch it pushed last time, as long as that branch
   is still on `origin` and not merged; once it is merged, the next run starts a new branch.
3. **Work in a temporary worktree.** `git fetch origin <base>`, then `git worktree add --detach <state dir>/wt-...` at
   `origin/<base>`, or at your open branch merged with `origin/<base>` so it is judged against the current rules. Your
   checkout, index, current branch and stash are never touched, and no local branch is created. If `origin/<base>`
   has no `.agentlore/config.json` yet, promote stops: merge the setup pull request first.
4. **Pick at most the room left** (`promote.maxPerPr`, default 15, minus what your open pull request already holds),
   ranked by `seen` across authors first (a learning that confirms an existing rule counts as that rule's `seen` + 1),
   then the most recently captured, then the shortest. Each file the pull request adds or changes under `rules/`,
   `decisions/` and `confirmations/` counts as one learning. Learnings that are already team rules with you as an author
   just leave the inbox. The rest stay in the inbox for the next run, and the pull request body says how many wait.
   When your pull request is full, nothing is added until it is merged or closed.
5. **Merge the learnings into `.agentlore/`.**
   - A learning that matches an existing rule or decision (same fingerprint, word similarity of at least 0.8, or a
     near-identical title; see [capture.md](capture.md#duplicates)) adds your confirmation:
     `.agentlore/confirmations/rules/<rule-id>/<your-name>.md` (decisions: `confirmations/decisions/<NNNN>/`), a small
     file with your name and the date. The rule's own file is not changed; its `seen` counts the confirmations and its
     authors include theirs. So two developers whose agents confirm the same rule at the same time add two different
     files, and their pull requests never conflict.
   - Anything new becomes `.agentlore/rules/<id>.md` (`status: approved`, `seen: 1`, `origin: <tool> <source>`) or
     `.agentlore/decisions/<NNNN>-<slug>.md` with the next number on the base branch and `status: accepted`. When
     another pull request open at the same time takes the same number, both still pass the check and merge; after
     the merge, the workflow's compile job gives the decision that reached the base branch later the next free number
     (see [compile.md](compile.md#--pr-the-regenerated-files-after-a-merge)).
   - Every learning is scrubbed again before it is written.
6. **Commit and push** only `.agentlore/` (`agentlore: N learnings from <you>`) to `origin/<branch>`. The instruction
   files are not part of the pull request, so two developers' pull requests never conflict on them. agentlore's
   commits skip your git hooks, never prompt for credentials, and, when unattended, are not signed.
7. **Open the pull request**: `gh pr create --draft --label agentlore` with the title `agentlore: N learnings from
   <you>`. Before that, `gh label create agentlore --force` makes sure the label exists; if the create still fails, it
   is retried without the label. When updating your open pull request instead, agentlore retitles it with the new
   total, updates the "waiting" line in its body, and adds a comment with the new items.
8. **Clean up.** The worktree is removed in every case. Promoted candidates leave the inbox; `state.json` records their
   fingerprints, `lastPromote`, your pull request and branch.

The pull request body has:

- a table of the items, each with its origin tool and source;
- "What agents will read": each item's line as it will appear in the compiled block (at most 600 characters each);
- how to change it: edit a file in the pull request (Files changed, then "Edit file"), or delete it to drop the
  learning; nothing needs to be run, because CI only lints `.agentlore/`;
- that the instruction files are regenerated in a separate pull request after the merge, and that Claude Code
  sessions get the merged rules from the SessionStart hook until then;
- that decisions are added as `accepted`, and `status: proposed` keeps one out;
- how many learnings still wait in your inbox, and how to turn auto-promote off.

Steps 3 and 6 to 8 are shared with `agentlore prune --pr`: `withTempWorktree` and `openOrUpdatePr` in `src/git.js`.

Without `gh`, or when `gh` cannot create the pull request, the branch is still pushed and promote prints a compare
URL to open it yourself. Two runs that push the same new branch at once do not open two pull requests: the second
fetches the branch and adds to it. Without an `origin` remote, a manual promote commits to a local branch
`agentlore/<you>-...` and prints its name.

`--dry-run` plans against your checkout without fetching, using the remote-tracking refs from the last fetch.

## --auto (the hook)

`promote --auto` prints nothing, always exits 0, and does nothing unless all of these hold:

- `promote.auto` is `true` (the default);
- at least `promote.minIntervalHours` (default 24) have passed since the last promote, or since your open pull request
  was found full;
- the last failed attempt was more than an hour ago;
- the repo has an `origin` remote and `gh` is installed (it never creates local-only branches or branches without a
  pull request);
- `origin/<base>` already has `.agentlore/config.json` (the setup pull request is merged).

While you are paused (`agentlore pause`), the hooks do not start the background run at all. Results and errors are
written to `log.jsonl`. `npx @samthebuilder/agentlore status` shows them and says why auto-promote is not running when it is not.

## Configuration (`.agentlore/config.json`)

```json
"promote": {
  "auto": true,              // false: hooks never open pull requests; manual promote still works
  "minIntervalHours": 24,    // at most one automatic promote per interval
  "base": "main",            // base branch; if origin has no such branch, origin/HEAD is used
  "branchPrefix": "agentlore/",
  "draft": true,
  "labels": ["agentlore"],
  "maxPerPr": 15             // at most this many learnings per pull request; the rest wait for the next one
}
```

## Pausing

- **Yourself only:** `agentlore pause` stops the background capture and promote for you in this repository;
  `agentlore resume` turns them back on. See [pause.md](pause.md).
- **Whole team:** set `"promote": { "auto": false }` and commit it. Learnings keep collecting in each developer's
  private inbox; nothing leaves the machine until someone runs `npx @samthebuilder/agentlore promote`.
- **One learning:** delete its file from the pull request, or close the pull request. A closed pull request's
  learnings are not proposed again.

## Where things are written

| What | Where |
|---|---|
| Branch with the changes | `origin/agentlore/<you>-<YYYYMMDD-HHmm>` |
| Pull request | GitHub, via `gh` |
| Temporary worktree | `<state dir>/wt-<time>-<pid>/`, always removed |
| Inbox and state | `$AGENTLORE_HOME/state/<repo-key>/` (mode 700) |
| Your checkout | never written |
