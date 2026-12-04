# agentlore doctor

Checks your setup and says what to fix. Run it after `init`, when a teammate's agent never seems to open a pull
request, or when CLAUDE.md stops changing after merges. Most setup problems are silent: the hooks exit 0 whatever
happens, and the compile job fails in the Actions tab where nobody looks. `doctor` prints one line per check, with
the fix for each one that is not ok.

It changes nothing. Its only network calls are `gh` calls (`gh auth status` and up to three reads of the GitHub API),
each with a 5-second limit.

## Usage

```
agentlore doctor [--json]
```

```
$ npx @samthebuilder/agentlore doctor
ok    node          Node.js 22.11.0
ok    repo          git repository at ~/src/app
ok    config        .agentlore/config.json is valid (targets: claude, agents)
ok    base          .agentlore/ is on origin/main (as of the last fetch)
ok    hooks         SessionStart and SessionEnd hooks in .claude/settings.json (run through npx)
ok    hook-run      hook session-start ran in 46 ms and printed nothing (the instruction files are current)
ok    hook-version  the hooks pin 0.1.1, the version running this check
ok    gh            gh is installed and logged in to github.com
ok    workflow      .github/workflows/agentlore.yml has the compile job
fail  actions-pr    GitHub does not let Actions open pull requests in acme/app, and there is no AGENTLORE_TOKEN secret, so the compile job fails after each merge and CLAUDE.md is not regenerated; fix: turn on "Allow GitHub Actions to create and approve pull requests" under Workflow permissions at https://github.com/acme/app/settings/actions (an organization owner may have to allow it first), or add a repository secret AGENTLORE_TOKEN (a fine-grained token with contents and pull requests write)
ok    paused        not paused; auto-promote is on
ok    privacy       transcripts off; user-level files off
ok    last-run      last background run (2026-12-03 08:03 UTC, session-end): captured 2, promoted 1
```

Each line is `ok`, `warn` or `fail`, the check's id, what it found and, unless it is ok, `fix:` and what to do.
A `fail` means something does not work for you or your team; a `warn` means something you may want to change, or
something doctor could not find out.

Exit codes: 0 when every check is ok or warn, 1 when any check fails, 2 on a usage error or outside a git repository.

## The checks

| Id | What it checks |
|---|---|
| `node` | The Node.js running agentlore is 18 or later. When the repository has agentlore hooks, also the `node` on PATH that the hooks run (when it is another one), and `npx` when a hook runs through npx. |
| `repo` | You are in a git repository (outside one, doctor exits 2). |
| `config` | `.agentlore/config.json` exists and is a JSON object. Fails before `init`, or when the file is broken, because the hooks then do nothing; doctor stops after this check. Fails when no valid target is left (no agent gets the team rules), and warns on a `version` other than 1 or unknown targets. |
| `base` | `.agentlore/` is on `origin/<base>` (`promote.base`, default `main`), read from the remote-tracking ref as of your last fetch, like `status`. Until it is there, learnings wait in your inbox. Warns when there is no `origin` remote, or when `origin/<base>` was never fetched. |
| `hooks` | The SessionStart and SessionEnd hooks are in `.claude/settings.json`, in either command shape `init` writes (npx, or the local `node_modules/.bin/agentlore` first) or a custom command. Fails when one is missing, when the file is not valid JSON, or when `"disableAllHooks": true` is set in `.claude/settings.json`, `.claude/settings.local.json` or your user settings. Warns when the hooks are only in `.claude/settings.local.json`, or when `.claude/settings.json` is git-ignored or not committed, so teammates don't get them. |
| `hook-run` | Runs this agentlore's own `hook session-start` the way Claude Code would (a child process, the hook payload on stdin, 5-second limit) and checks that it exits 0 and prints nothing or one JSON object. It runs with `--read-only`: the one-time pull request notice stays unshown and the git post-commit hook is left alone. Warns when it takes over 1.5 s. Only when a SessionStart hook is installed. |
| `hook-version` | The version the hook commands pin against the version running doctor. Warns when they differ (`npx @samthebuilder/agentlore@<version> init` moves the pins), or when a hook pins the unscoped npm name `agentlore`, which is a different package. |
| `local-bin` | Only when `package.json` lists `@samthebuilder/agentlore` or a hook runs the local binary: `node_modules/.bin/agentlore` exists and the hooks run it first. Warns when it is missing (run your package manager's install; the hooks fall back to npx meanwhile) or when the hooks and `package.json` disagree. |
| `gh` | `gh` is on PATH and `gh auth status` succeeds for the origin's host. A fail while auto-promote would need it (origin set, `promote.auto` on, not paused), a warning otherwise. Warns when GitHub cannot be reached. Not checked when origin is on GitLab, Bitbucket or another known non-GitHub host. |
| `workflow` | `.github/workflows/agentlore.yml` exists, has the compile job (`compile --pr`, or the Action in `compile` mode), and is on `origin/<base>`. Without it nothing regenerates CLAUDE.md and the other files after merges. |
| `actions-pr` | Only on a GitHub origin with the compile job. Whether the compile job can open its pull request: the repository setting "Allow GitHub Actions to create and approve pull requests" (`gh api repos/<owner>/<repo>/actions/permissions/workflow`, field `can_approve_pull_request_reviews`), or a secret named `AGENTLORE_TOKEN` (`gh secret list`, then the organization secrets shared with the repository). Fails when the setting is off and there is no such secret. Reading the setting needs admin rights on the repository: without them, or without a working `gh`, the result is "unknown" with the page to check by hand, never a fail. |
| `paused` | Whether you paused agentlore here (`agentlore pause` or `AGENTLORE_AUTO=0`), or the team turned auto-promote off (`promote.auto: false`). Both warn. |
| `privacy` | Your opt-ins for the sources that read private data, transcripts and user-level files: each is on only when the team config allows it and you opted in (see [capture](capture.md)). Warns when transcript capture is on but the `claude` CLI is not on PATH. |
| `last-run` | The last background run from your private `log.jsonl`, and the last failed automatic promote. Warns on a failed run with its error (scrubbed, first line), or when a run skipped promote because `gh` or `origin` is still missing. |

## JSON

`--json` prints `{ "ok": <no check failed>, "checks": [{ "id", "level", "message", "fix" }] }`, the checks in the
order above. `level` is `ok`, `warn` or `fail`; `fix` is null for an ok check. A check that does not apply
(`hook-run` without a SessionStart hook, `local-bin` without a local install, `actions-pr` without a GitHub origin
and the compile job) is left out.

## Limits

- `hook-run` runs the agentlore that runs doctor, not the version the hooks pin through npx: that one may need a
  download, and doctor makes no network calls besides `gh`. `hook-version` reports when the two differ.
- doctor sees your terminal's PATH. Claude Code started from somewhere else (an IDE, the macOS Dock) may run the
  hooks with another one.
- `base` and `workflow` read `origin/<base>` as of your last fetch; run `git fetch` first for the current state.
- `actions-pr` needs admin rights to read the setting. Repository and organization secrets are listed by name only;
  GitHub never returns their values, and doctor never prints gh's output. It does not check that the token in
  `AGENTLORE_TOKEN` is valid or has the right permissions; the compile job's log has GitHub's error when it does not.
  See [CI](ci.md).
