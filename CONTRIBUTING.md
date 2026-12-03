# Contributing to agentlore

Thanks for helping. Bug reports, small fixes and documentation improvements are welcome as pull requests. For a new command, source or target, open an issue first so we can agree on the shape in [SPEC.md](SPEC.md).

## Ground rules

- **Zero runtime dependencies.** `package.json` has no `dependencies`, and no `preinstall`, `install` or `postinstall` scripts. Use the Node.js standard library. Dev tooling must not change this.
- **No telemetry.** agentlore sends nothing anywhere. The only child processes are `git`, `gh` and, when transcript capture is on, `claude`. Do not add network calls.
- **Invisible hooks.** Hook paths never block, never print noise, never touch the user's working tree or current branch, and always exit 0.
- **Small output.** Commands print a few lines; `--json` gives machine output. Exit codes: 0 ok, 1 findings or a failed check, 2 usage or environment error.
- **Private by default.** Anything that leaves the machine goes through the scrubber first. Logs never contain learning text.
- **Synthetic test data only.** Never commit real memory files, transcripts, rules from a real team, tokens or personal data. Write fixtures by hand.

## Code layout

- `bin/agentlore.js`: the entry point.
- `src/cli.js`: argument parsing, dispatch, and each command's usage and flags (`SPECS`). A new flag must be added there, or the CLI rejects it with exit 2.
- `src/commands/<name>.js`: one module per command, exporting `async function run(args, ctx)` that returns an exit code. `ctx` is `{ cwd, root, config, json, quiet, flags, out, err, emit }`.
- `src/`: shared modules (front matter, config, model, compile, scrub, inbox, paths, util).
- `action/action.yml`: the GitHub Action.
- `docs/`: one page per command, plus [how-it-works.md](docs/how-it-works.md) and [ci.md](docs/ci.md).

The code is ESM with JSDoc types and runs on Node.js 18 or later.

## Tests

```sh
node --test              # unit tests, test/*.test.js
node scripts/e2e.mjs     # end-to-end lifecycle in a temporary sandbox
```

The end-to-end test runs the real CLI with HOME, AGENTLORE_HOME, CLAUDE_CONFIG_DIR, CODEX_HOME and GIT_CONFIG_GLOBAL pointing into a temporary directory, a local bare `origin`, and a fake `gh` that records its arguments. It never touches your configuration or the network. It needs git, and runs on macOS and Linux. Pass `--keep` to keep the sandbox.

CI runs the unit tests on Node.js 18, 20 and 22, and the end-to-end test on Node.js 20. Both must pass before a pull request is merged.

## Pull requests

- Keep changes focused, with tests for new behavior.
- Update the command's page in `docs/` and, if behavior changes, SPEC.md and CHANGELOG.md.
- Use plain commit messages that say what changed and why.
- Pin any new GitHub Action to a full commit SHA, with the tag in a comment.

By contributing, you agree that your contributions are licensed under the [Apache License 2.0](LICENSE).
