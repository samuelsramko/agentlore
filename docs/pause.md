# agentlore pause and resume

`pause` stops the background capture and promote for you, in this repository only. Your teammates are not affected,
and your agent still gets the team context: the SessionStart hook keeps working. `resume` turns the background runs
back on.

## Usage

```
agentlore pause [--json]
agentlore resume [--json]
```

```
$ agentlore pause
agentlore: paused for you in this repo; your agent still gets the team context. Resume with: agentlore resume
$ agentlore resume
agentlore: resumed; learnings flow to the team again
```

While paused, the SessionEnd and git post-commit hooks start no background run, so nothing new reaches your inbox and
no pull request is opened or updated. Learnings already in your inbox stay there. `agentlore capture` and
`agentlore promote` still work when you run them by hand. `agentlore status` shows `paused for you (agentlore resume)`.

The pause is kept in your private state (`paused` and `pausedAt` in `state.json`), not in the repository.

## AGENTLORE_AUTO=0

Setting `AGENTLORE_AUTO=0` in your environment pauses agentlore in every repository for as long as it is set.
`resume` cannot undo it and says so: `agentlore: still paused: AGENTLORE_AUTO=0 is set in your environment; unset it to
resume`. `status` reports it the same way.

## Other ways to stop it

- **The whole team, pull requests only:** set `"promote": { "auto": false }` in `.agentlore/config.json` and commit
  it. Capture keeps filling each developer's inbox; nothing leaves a machine until someone runs `agentlore promote`.
- **For good:** [`agentlore uninstall`](uninstall.md).

## JSON

`pause --json` prints `{ "paused": true, "changed": <whether it was not paused before> }`. `resume --json` prints
`{ "paused": <still paused by AGENTLORE_AUTO=0>, "changed": <whether it was paused>, "pausedBy": "AGENTLORE_AUTO=0" | null }`.
