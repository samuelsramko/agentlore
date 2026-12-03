# agentlore capture

`capture` collects what your coding agents learned on this machine into a private inbox. `promote` later turns
the inbox into a draft pull request, where the team reviews it: merging approves it.

After `agentlore init`, capture runs on its own in the background when a Claude Code session ends. It prints
nothing, does not block the session, and never fails your command.

```
agentlore capture [--auto] [--source <id>] [--transcript <path>] [--json]
```

- No flags: runs every configured source and prints `captured N new learnings (M already in team context)`.
- `--source <id>`: runs one source only (`claude-memory`, `claude-local`, `codex`, `cursor-local`, `transcript`).
- `--transcript <path>`: the Claude Code session transcript for the `transcript` source.
- `--json`: prints the structured result: counts per source, drops by reason, and the new items' titles.
- `--auto`: the background mode. Prints nothing and always exits 0.

## What is read

| Source | Files | What becomes a candidate |
|---|---|---|
| `claude-memory` | `<claudeDir>/projects/<projectKey>/memory/*.md` and the bullets of `MEMORY.md` in the same folder. In a linked git worktree, the main repository's memory folder too. | Memories of type `feedback` or `project`, or without a type. The title comes from the memory's name or description; the body is the first 1 to 3 sentences, without the "Why:" backstory. When the memory states a fact and its "How to apply:" line is the instruction, that line is kept. A `MEMORY.md` bullet becomes a candidate only when it has no linked file. |
| `claude-local` | `<root>/CLAUDE.local.md`; `<claudeDir>/CLAUDE.md` only with `capture.includeUserLevel` | Bullet items and short paragraphs outside the agentlore block |
| `codex` | `$CODEX_HOME/memories/**/MEMORY.md` and `memories_v2/**/MEMORY.md`; `$CODEX_HOME/AGENTS.md` only with `capture.includeUserLevel` | Bullets under "User preferences", "Reusable knowledge" and "Failures and how to do differently", only from task groups whose `cwd` is this repository or a folder in it (that folder becomes the scope) |
| `cursor-local` | `.cursor/rules/**/*.mdc` that `git status` reports as untracked, ignored or modified | Rule bodies; the file's `globs` become the scope |
| `transcript` | The session transcript, only with `capture.transcripts: true` and the `claude` CLI on `PATH` | At most 5 learnings that `claude -p` extracts from the last 200 user and assistant text turns |

`claudeDir` is `$CLAUDE_CONFIG_DIR` or `~/.claude`. `CODEX_HOME` defaults to `~/.codex`.

Capture remembers the sha1 of every file it read (in local state, see below). A file whose content has not changed
since the last run is not parsed again, so a normal run takes a few tens of milliseconds.

## What is never read

- Claude memories of type `user` (your role and preferences) or `reference` (pointers to dashboards, docs, people).
- The "Why:" part of a memory. It often quotes a conversation or names the person who asked.
- Codex memories for other projects. Codex keeps one store for all projects, so capture reads only task groups whose
  `cwd` is inside this repository. It never reads `memory_summary.md` (it holds your user profile),
  `raw_memories.md`, `rollout_summaries/` or `skills/`.
- Cursor rules that are already committed, and the files agentlore generates (`agentlore*.mdc`).
- In a transcript: tool calls, tool outputs, file contents, thinking, images, system reminders, slash-command output,
  and subagent (sidechain) turns.
- Transcripts at all, unless you turn them on. User-level files (`~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`),
  unless you turn them on.

## Privacy guarantees

- **Capture stays on your machine.** It writes only to `$AGENTLORE_HOME/state/<repoKey>/` (default `~/.agentlore`):
  folders mode 700, files mode 600. Nothing reaches the team until `promote` opens a pull request, and only what is
  in the inbox can be promoted.
- **Every candidate is scrubbed** before it is stored: private keys, API tokens, JWTs, connection strings,
  credentials in URLs, `password=`-style assignments and high-entropy strings become `[redacted]`, emails become
  `[email]`, and home paths become `~`.
- **Candidates are dropped**, not stored, when they are empty, longer than 600 characters, more than 30% redacted,
  or look personal: career and salary, health, family, or text that names people ("Alex asked...", "ping Robin").
- **Origins are anonymized.** A candidate records the tool, the source and the file, with the Claude project folder
  (which contains your absolute path) shown as `<project>` and your home as `~`.
- **Transcripts go only to your own `claude` CLI**, and only when `capture.transcripts` is true in the team config
  and you opted in yourself (see "Private data needs your own opt-in"). The turns are
  scrubbed before they are sent. The nested `claude -p` runs with no tools, no hooks, no MCP servers and no saved
  session, from a temporary folder, with `AGENTLORE_NESTED=1` so agentlore's own hooks cannot start a loop. It uses your
  Claude account, like any other session. Its answer is scrubbed and filtered like every other candidate.
- **Duplicates are skipped.** A candidate is not added when the team already has it (same fingerprint, or a
  word-overlap similarity of 0.8 or more with a rule or decision), when it is already in your inbox, or when it was
  already promoted.

## Turning sources off

In `.agentlore/config.json` (shared by the team):

```json
{
  "capture": {
    "sources": ["claude-memory", "claude-local", "codex", "cursor-local"],
    "transcripts": false,
    "includeUserLevel": false
  }
}
```

- Remove an id from `sources` to stop reading that source.
- `transcripts: true` allows the transcript source (off by default).
- `includeUserLevel: true` allows `~/.claude/CLAUDE.md` and `~/.codex/AGENTS.md` (off by default).

### Private data needs your own opt-in

`transcripts` and `includeUserLevel` read your private data, and `.agentlore/config.json` is shared: one merged pull
request changes it for everyone. So the shared setting only allows them. Each takes effect on your machine only when
you also turn it on yourself, in your own `$AGENTLORE_HOME/config.json` (default `~/.agentlore/config.json`, never
committed):

```json
{ "capture": { "transcripts": true, "includeUserLevel": true } }
```

or with the environment variables `AGENTLORE_TRANSCRIPTS=1` and `AGENTLORE_INCLUDE_USER_LEVEL=1` (`=0` turns one off
again, whatever the file says). Without your opt-in, agentlore never reads your transcripts or user-level files, even
when the team config enables them.

To drop a single candidate before it is promoted, delete its file in
`~/.agentlore/state/<repoKey>/inbox/`. `agentlore status` shows the inbox.

## Method and limits

- The kind is `decision` when the text reads like an architectural choice ("we decided", "we chose", "all X go
  through the Y service", an ADR); otherwise `rule`. Decisions are promoted as `proposed` and need review.
- Titles are rewritten lightly ("The user prefers X" becomes "Prefer X", long titles are cut at a clause boundary).
  They are not rewritten by a model.
- The personal-data check is a heuristic. It is kept narrow so ordinary engineering words ("health check",
  "flutter doctor") do not trigger it, which means it can miss things. The pull request review is the real gate.
- The first run in a project with many existing memories can add hundreds of candidates at once (a few seconds of
  work); later runs read only changed files.
