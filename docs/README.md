# agentlore documentation

Start with the [project README](../README.md) for the overview and the quickstart.

## Concepts

- [How it works](how-it-works.md): the flow from an agent's local memory to a merged team rule, with a diagram; the file formats, compile targets, capture, promote, hooks and local state.
- [CI](ci.md): the GitHub Action, its `check` and `review` modes, and the workflow `init` installs.

## Commands

| Command | Doc | In one line |
|---|---|---|
| `agentlore init` | [init.md](init.md) | Set up `.agentlore/`, the Claude Code hooks and CI in a repository. Run once. |
| `agentlore compile` | [compile.md](compile.md) | Write the team block into CLAUDE.md, AGENTS.md, Cursor, Copilot and Windsurf files; `--check` for CI. |
| `agentlore capture` | [capture.md](capture.md) | Collect local learnings into your private inbox, scrubbed. |
| `agentlore promote` | [promote.md](promote.md) | Open or update a draft pull request with your learnings. Merging approves them. |
| `agentlore hook`, `agentlore background` | [hooks.md](hooks.md) | What the SessionStart and SessionEnd hooks do, and the background run. |
| `agentlore lint` | [lint.md](lint.md) | Check rules for schema, size budget, secrets, prompt injection, conflicts, duplicates and stale refs. |
| `agentlore drift` | [drift.md](drift.md) | Compare what your agent loads with the team's context. |
| `agentlore prune` | [prune.md](prune.md) | Find expired, stale and duplicate rules; the weekly review issue. |

`agentlore status` shows your inbox, the last background run and open agentlore pull requests. `agentlore --help` lists every command and flag.

## Reference

- [SPEC.md](../SPEC.md): the specification every module is built against (file formats, config, local state, exit codes).
- [SECURITY.md](../SECURITY.md): the threat model and how to report a vulnerability.
- [examples/.agentlore/](../examples/.agentlore/): three example rules, a decision and a config.
- [CONTRIBUTING.md](../CONTRIBUTING.md) and [CHANGELOG.md](../CHANGELOG.md).
