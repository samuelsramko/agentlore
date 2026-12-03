# agentlore status

Shows whether the background loop works for you in this repository, and why not when it does not. It changes
nothing. Its only network call is one `gh pr view` for your last pull request, with a 4-second limit.

## Usage

```
agentlore status [--json]
```

```
inbox: 2 learnings waiting; next auto-promote after 2026-12-04 08:03 UTC
last capture: 2026-12-03 08:03 UTC; last promote: 2026-12-03 08:03 UTC
open PR: https://github.com/example/app/pull/7
hooks: SessionStart (.claude/settings.json), SessionEnd (.claude/settings.json); git post-commit off
last run: 2026-12-03 08:03 UTC session-end, captured 2, promoted 2
```

- **inbox:** learnings in your private inbox that are not promoted yet, then when the next automatic promote can
  happen, or why it cannot:
  - `paused for you (agentlore resume)`, or `paused for you (AGENTLORE_AUTO=0 is set in your environment; unset it to resume)`;
  - `auto-promote is off (promote.auto: false)`;
  - `waiting for .agentlore/ to reach origin/main (push it, or merge the PR that adds it)`;
  - `auto-promote skipped: gh not found (install the GitHub CLI or run agentlore promote)`, or `no origin remote`;
  - `auto-promote failed: <error> (next try after <time>, or run agentlore promote)`: a failed run waits an hour.
- **last capture, last promote:** times in UTC.
- **Your last agentlore pull request,** with its state from `gh`: `open PR:`, `last PR merged:`,
  `last PR closed without merging:`, or `last PR opened:` when `gh` is missing or does not answer in time. After a
  manual promote without `gh`: `branch pushed without a PR:` and the compare URL.
- **hooks:** which settings files hold the agentlore SessionStart and SessionEnd hooks, and whether the git
  post-commit hook is installed.
- **last run:** the last background run from `log.jsonl`, with its counts and error.

Outside a repository that has `.agentlore/config.json`, it prints one line (`not set up in this repo; run npx
agentlore init`) and exits 0. Exit 2 when `.agentlore/config.json` is not valid JSON, or outside a git repository.

## JSON

`--json` prints `initialized`, `inbox`, `lastCapture`, `lastPromote`, `openPr`, `prState` (`open`, `merged`,
`closed` or null), `branch`, `compareUrl`, `autoPromote`, `paused`, `pausedBy` (`agentlore pause`,
`AGENTLORE_AUTO=0` or null), `pausedAt`, `nextAutoPromote` (null when due now, paused or off), `blocked` (`paused`,
`off`, `waiting`, `skipped`, `failed` or null), `waitingFor`, `autoPromoteNote`, `hooks` (`sessionStart`,
`sessionEnd`, `postCommit`), `lastRun`, `lastError` and `stateDir`. In a repository without agentlore it prints
`{ "initialized": false }`.
