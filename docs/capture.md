# agentlore capture

`capture` collects what your coding agents learned on this machine into a private inbox. `promote` later turns
the inbox into a draft pull request, where the team reviews it: merging approves it.

After `agentlore init`, capture runs on its own in the background when a Claude Code session ends. It prints
nothing, does not block the session, and never fails your command.

```
agentlore capture [--source <id>] [--transcript <path>] [--auto] [--json]
```

- No flags: runs every configured source and prints what it captured:

  ```
  captured 2 new learnings (3 already in team context, 1 duplicate)
    Migrations need a down step
    Payments go through the ledger (decision)
  1 skipped: contained a secret
  ```

  The count names only the parts that apply: already in the team context, already in your inbox, or duplicates
  within this run. Up to five titles follow, marked `(decision)` or `(confirms <rule id>)`, then "... and N more".
- `--source <id>`: runs one source only (`claude-memory`, `claude-local`, `codex`, `cursor-local`, `transcript`).
- `--transcript <path>`: the Claude Code session transcript for the `transcript` source.
- `--json`: prints the structured result: `captured`, `duplicates`, `duplicateOf` (`team`, `inbox`, `batch`),
  `dropped` (`empty`, `tooLong`, `redacted`, `personal`), counts per source, and the new items' titles.
- `--auto`: the background mode. Prints nothing and always exits 0.

## What is read

| Source | Default | Files | What becomes a candidate |
|---|---|---|---|
| `claude-memory` | on | `<claudeDir>/projects/<projectKey>/memory/*.md` and the bullets of `MEMORY.md` in the same folder. In a linked git worktree, the main repository's memory folder too. | Memories of type `feedback` or `project`, or without a type. The title comes from the memory's name or description; the body is the first 1 to 3 sentences, without the "Why:" backstory. When the memory states a fact and its "How to apply:" line is the instruction, that line is kept. A `MEMORY.md` bullet becomes a candidate only when it has no linked file. |
| `codex` | on | `$CODEX_HOME/memories/**/MEMORY.md` and `memories_v2/**/MEMORY.md`; `$CODEX_HOME/AGENTS.md` only with `capture.includeUserLevel` and your own opt-in | Bullets under "User preferences", "Reusable knowledge" and "Failures and how to do differently", only from task groups whose `cwd` is this repository or a folder in it (that folder becomes the scope). From AGENTS.md: bullets and short paragraphs, except first-person ones. |
| `cursor-local` | on | `.cursor/rules/**/*.mdc` that `git status` reports as untracked, ignored or modified | Rule bodies; the file's `globs` become the scope |
| `claude-local` | off | `<root>/CLAUDE.local.md`; `<claudeDir>/CLAUDE.md` only with `capture.includeUserLevel` and your own opt-in | Bullet items and short paragraphs outside the agentlore block, except first-person ones |
| `transcript` | off | The session transcript, only with `capture.transcripts` in effect and the `claude` CLI on `PATH` | At most 5 learnings that `claude -p` extracts from the last 200 user and assistant text turns |

`claudeDir` is `$CLAUDE_CONFIG_DIR` or `~/.claude`. `CODEX_HOME` defaults to `~/.codex`.

`CLAUDE.local.md` is where developers keep personal preferences, so `claude-local` is not in the default sources. When
a team adds it, lines written in the first person ("Run lint before asking me to review", "I like tabs") are still
skipped: they describe one developer, not the team. "I", "me", "my", "mine" and "myself" count only as words, not
inside a path, file name or code span (`/me`, `my-app`, `I/O`). The same filter applies to user-level files.

Titles come from the first sentence of the text (for Claude memories, from the name or description). A Cursor rule's
`description` is not used as the title.

Capture remembers the sha1 of every file it read (in local state, see below). A file whose content has not changed
since the last run is not parsed again, so a normal run takes a few tens of milliseconds. Files over 64 KB are skipped
and counted, and one run parses at most 512 KB; the rest waits for the next run.

### The first run

The first capture on a machine reads only Claude memory files changed in the last 30 days, so an old memory folder
does not turn into one huge pull request. Older files are recorded as seen and not captured. Change the window with
`capture.backfillDays` in `.agentlore/config.json`; `0` reads every file.

## What is never read

- Claude memories of type `user` (your role and preferences) or `reference` (pointers to dashboards, docs, people).
- The "Why:" part of a memory. It often quotes a conversation or names the person who asked.
- Codex memories for other projects. Codex keeps one store for all projects, so capture reads only task groups whose
  `cwd` is inside this repository. It never reads `memory_summary.md` (it holds your user profile),
  `raw_memories.md`, `rollout_summaries/` or `skills/`.
- Cursor rules that are already committed, and the files agentlore generates (`agentlore*.mdc`).
- In a transcript: tool calls, tool outputs, file contents, thinking, images, system reminders, slash-command output,
  and subagent (sidechain) turns.
- `CLAUDE.local.md`, unless the team adds `claude-local` to `capture.sources`. Transcripts and user-level files
  (`~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`), unless the team config allows them and you opt in.

## What is kept and what is dropped

- **Capture stays on your machine.** It writes only to `$AGENTLORE_HOME/state/<repoKey>/` (default `~/.agentlore`):
  folders mode 700, files mode 600. Nothing reaches the team until `promote` opens a pull request, and only what is
  in the inbox can be promoted.
- **Every candidate is scrubbed** before it is stored: private keys, API tokens in known formats, JWTs, connection
  strings, credentials in URLs, values of `password=`, `DB_PASSWORD=`, `"apiKey":`-style assignments, and long
  random-looking strings become `[redacted]`; emails become `[email]`; home paths become `~`.
- **A candidate with a secret or an email is dropped**, not stored: a placeholder in a team rule would still tell the
  team that a key or an address was there, and the rule rarely reads well without it. The same goes for text that
  already holds `[redacted]` or `[email]`. Home paths do not count. The count appears as "N skipped: contained a
  secret".
- **Candidates are also dropped** when they are empty, longer than 600 characters, or look personal: career and
  salary, health, family, or text that names people ("Alex asked...", "ping Robin").
- **Origins are anonymized.** A candidate records the tool, the source and the file, with the Claude project folder
  (which contains your absolute path) shown as `<project>` and your home as `~`.
- **Transcripts go only to your own `claude` CLI**, and only when `capture.transcripts` is true in the team config
  and you opted in yourself (see below). The turns are scrubbed before they are sent. The nested `claude -p` runs
  with no tools, no hooks, no MCP servers and no saved session, from a temporary folder, with `AGENTLORE_NESTED=1` so
  agentlore's own hooks cannot start a loop. It uses your Claude account, like any other session. Its answer is
  scrubbed and filtered like every other candidate.

The scrubber and the personal-data check match patterns. They catch common formats and phrasings, including
command-line and prose forms (`curl -u user:pass`, `mysql -pPASS`, "the password is ..."), and miss secrets phrased
some other way, tokens in formats they do not know, and personal details said another way. The pull request
review is the backstop where a person checks the text; `agentlore promote --dry-run --verbose` shows it before it
leaves your machine.

## Duplicates

A candidate is skipped when it is the same learning as a team rule or decision you are already an author of, an
inbox entry, a learning you already promoted, or another candidate of the same run. The same learning means:

- the same fingerprint (title and body, lowercased, without markdown and punctuation);
- a word-overlap (Jaccard) similarity of 0.8 or more on title and body; or
- a near-identical title: after dropping words like "a", "the", "to" and folding plurals, the shorter title's words
  appear in the longer one in the same order, with at most one extra word (none when the shorter title has two
  words), and both or neither are negated. "Migrations need a down step" and "Every migration needs a down step"
  match; "Use pnpm for builds" and "Use npm for builds" do not. A one-word title matches nothing.

A match with a team rule or decision that does not list you yet (in its `authors` or a confirmation) is kept and
marked `(confirms <id>)`: promote adds your confirmation file, which raises its `seen` count, instead of adding a
second rule. A paraphrase in other words is a new
candidate; `lint` and `prune` report near-duplicate rules later.

## Turning sources off

In `.agentlore/config.json` (shared by the team):

```json
{
  "capture": {
    "sources": ["claude-memory", "codex", "cursor-local"],
    "transcripts": false,
    "includeUserLevel": false,
    "backfillDays": 30
  }
}
```

- Remove an id from `sources` to stop reading that source; add `claude-local` to read `CLAUDE.local.md`.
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
`~/.agentlore/state/<repoKey>/inbox/`. `agentlore status` shows the inbox, and `agentlore pause` stops the background capture for you.

## Method and limits

- The kind is `decision` when the text reads like an architectural choice ("we decided", "we chose", "all X go
  through the Y service", an ADR); otherwise `rule`. Promote adds decisions as `accepted`; reviewers can set
  `status: proposed` to keep one out.
- Titles are rewritten lightly ("The user prefers X" becomes "Prefer X", long titles are cut at a clause boundary).
  They are not rewritten by a model.
- The personal-data check is kept narrow so ordinary engineering words ("health check", "flutter doctor") do not
  trigger it, which means it can miss things.
- Matching duplicates compares words and titles, not meaning.
