# agentlore documentation

Start with the [project README](../README.md) for the overview and the quickstart.

## Concepts

- [How it works](how-it-works.md): the flow from an agent's local memory to a merged team rule, with a diagram; the file formats, compile targets, capture, promote, hooks, local state and configuration.
- [CI](ci.md): the workflow `init` installs (the `check`, `compile` and `review` jobs), the GitHub setting the `compile` job needs, and the GitHub Action.
- [Hooks](hooks.md): what the SessionStart and SessionEnd hooks do and cost, and the background run.

## Commands

| Command | Doc | In one line |
|---|---|---|
| `agentlore init` | [init.md](init.md) | Set up `.agentlore/`, the Claude Code hooks and the workflow in a repository. Run once. |
| `agentlore compile` | [compile.md](compile.md) | Write the team block into CLAUDE.md, AGENTS.md, Cursor, Copilot and Windsurf files; `--check` and `--pr` for CI. |
| `agentlore capture` | [capture.md](capture.md) | Collect local learnings into your private inbox, scrubbed. |
| `agentlore promote` | [promote.md](promote.md) | Open or update a draft pull request with your learnings. Merging approves them. |
| `agentlore status` | [status.md](status.md) | Your inbox, the last run, your last pull request, and why auto-promote is not running. |
| `agentlore doctor` | [doctor.md](doctor.md) | Check the setup (hooks, `gh`, the GitHub setting the workflow needs) and print the fix for each problem. |
| `agentlore pause`, `agentlore resume` | [pause.md](pause.md) | Stop or restart the background runs for you in one repository. |
| `agentlore uninstall` | [uninstall.md](uninstall.md) | Remove the hooks, the workflow and the generated blocks. |
| `agentlore lint` | [lint.md](lint.md) | Check rules for schema, size budget, secrets, prompt-injection patterns, conflicts, duplicates and stale refs. |
| `agentlore drift` | [drift.md](drift.md) | Compare what your agent loads with the team's context. |
| `agentlore prune` | [prune.md](prune.md) | Find expired, stale and duplicate rules; the weekly review issue. |
| `agentlore hook`, `agentlore background` | [hooks.md](hooks.md) | Internal: what the hooks run. |

`agentlore --help` lists the commands, and `agentlore <command> --help` (or `agentlore help <command>`) prints a
command's flags without running it. A flag a command does not take exits 2.

## Reference

- [SPEC.md](../SPEC.md): the specification every module is built against (file formats, config, local state, exit codes).
- [SECURITY.md](../SECURITY.md): the threat model and how to report a vulnerability.
- [examples/.agentlore/](../examples/.agentlore/): three example rules, a decision and a config.
- [CONTRIBUTING.md](../CONTRIBUTING.md) and [CHANGELOG.md](../CHANGELOG.md).
