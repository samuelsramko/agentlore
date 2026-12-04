// agentlore hook <session-start|session-end|post-commit>: entry points for the Claude Code hooks and the git post-commit hook.
// A hook never blocks a session, never prints noise and never fails: every path exits 0 and nothing reaches stderr.
// The one message for the developer is a one-time SessionStart `systemMessage` after a background run opened or
// updated a pull request (see prNotice).
// Payloads (https://code.claude.com/docs/en/hooks): every event gets { session_id, transcript_path, cwd, hook_event_name };
// SessionStart adds `source` (startup|resume|clear|compact|fork), SessionEnd adds `reason` (clear|resume|logout|prompt_input_exit|other).
// The hooks have no matcher on purpose: every SessionStart source starts the model with CLAUDE.md read from disk and
// the earlier additionalContext gone (clear, compact) or old (resume, fork), so the stale block and conflict notes
// belong in each; and capture after any SessionEnd reason is wanted. Claude Code waits for SessionStart before it
// sends the first prompt, so the start-up cost matters: see hookCommand in src/settings.js for the local-first command.
import { spawn } from 'node:child_process'
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, renameSync, rmSync, writeFileSync, chmodSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PACKAGE, version } from '../cli.js'
import { hasConfig, loadConfig } from '../config.js'
import { loadState } from '../inbox.js'
import { findRoot, stateDir } from '../paths.js'
import { readJson, writeFully, writeJson } from '../util.js'

export const BIN = fileURLToPath(new URL('../../bin/agentlore.js', import.meta.url))
const EVENTS = ['session-start', 'session-end', 'post-commit']
/** SessionStart must answer within 1.5 s; leave room for process start and exit. */
const START_BUDGET_MS = 1100
const MARKER = '# agentlore:post-commit'
const PREV = 'post-commit.agentlore-prev'

/**
 * Reads a hook payload from a stream; resolves '' on a TTY, on error, or after `ms` without end-of-input.
 * @param {NodeJS.ReadStream | import('node:stream').Readable} stream @param {number} [ms]
 * @returns {Promise<string>}
 */
export function readStdin(stream, ms = 200) {
  return new Promise((resolve) => {
    if (!stream || /** @type {any} */ (stream).isTTY) return resolve('')
    let data = ''
    let done = false
    const finish = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      stream.removeListener('data', onData)
      try { stream.pause(); /** @type {any} */ (stream).destroy?.() } catch {}
      resolve(data)
    }
    /** @param {any} chunk */
    const onData = (chunk) => { data += String(chunk); if (data.length > 1_000_000) finish() }
    const timer = setTimeout(finish, ms)
    try {
      stream.on('data', onData)
      stream.once('end', finish)
      stream.once('error', finish)
      stream.resume()
    } catch { finish() }
  })
}

/** @param {string} text @returns {Record<string, any>} */
export function parsePayload(text) {
  try {
    const v = JSON.parse(text)
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {}
  } catch { return {} }
}

/**
 * Starts `agentlore background` fully detached (own session, stdio ignored) and returns at once.
 * @param {string} event @param {string} root @param {string} [transcript]
 */
export function spawnBackground(event, root, transcript) {
  const args = [BIN, 'background', '--event', event, '--cwd', root]
  if (typeof transcript === 'string' && transcript && !transcript.startsWith('-')) args.push('--transcript', transcript)
  const child = spawn(process.execPath, args, {
    cwd: root, detached: true, stdio: 'ignore', windowsHide: true, env: { ...process.env, AGENTLORE_BACKGROUND: '1' },
  })
  child.on('error', () => {})
  child.unref()
}

/** Single-quotes a string for /bin/sh. @param {string} s */
const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`

/** @param {string} ver */
export function postCommitScript(ver) {
  return [
    '#!/bin/sh',
    `${MARKER} (installed because hooks.gitPostCommit is true in .agentlore/config.json; set it to false to remove)`,
    `# Runs agentlore in the background after each commit; it never changes the commit's outcome.`,
    `prev="$(dirname "$0")/${PREV}"`,
    'status=0',
    'if [ -x "$prev" ]; then "$prev" "$@"; status=$?; fi',
    'if [ -z "$AGENTLORE_BACKGROUND$AGENTLORE_NESTED" ]; then',
    `  if [ -f ${shq(BIN)} ]; then ${shq(process.execPath)} ${shq(BIN)} hook post-commit`,
    `  else npx -y ${PACKAGE}@${ver} hook post-commit; fi </dev/null >/dev/null 2>&1 &`,
    'fi',
    'exit $status',
    '',
  ].join('\n')
}

/**
 * Installs (enabled) or removes (disabled) the git post-commit hook, chaining a pre-existing hook. Idempotent.
 * Skips repos with core.hooksPath set (husky, lefthook...): those hooks belong to another tool.
 * @param {string} root @param {boolean} enabled
 * @returns {Promise<'installed'|'unchanged'|'removed'|'skipped'>}
 */
export async function syncPostCommitHook(root, enabled) {
  const git = await import('../git.js')
  const common = git.commonDir(root)
  if (!common) return 'skipped'
  const dir = join(common, 'hooks')
  const file = join(dir, 'post-commit')
  const prev = join(dir, PREV)
  const current = existsSync(file) ? readFileSync(file, 'utf8') : null
  const ours = current !== null && current.includes(MARKER)
  if (!enabled && !ours) return 'unchanged' // the common case: no git process spawned
  if (git.configValue(root, 'core.hooksPath')) return 'skipped'
  if (!enabled) {
    if (!ours) return 'unchanged'
    if (existsSync(prev)) renameSync(prev, file)
    else rmSync(file, { force: true })
    return 'removed'
  }
  const want = postCommitScript(version())
  if (current === want) return 'unchanged'
  if (current !== null && !ours) {
    if (existsSync(prev)) return 'skipped' // someone else replaced ours; leave both alone
    renameSync(file, prev)
  }
  writeFileSync(file, want, { mode: 0o755 })
  try { chmodSync(file, 0o755) } catch {}
  return 'installed'
}

/** @param {any} c @returns {string} */
function describe(c) {
  if (typeof c === 'string') return c
  if (!c || typeof c !== 'object') return ''
  return String(c.message || c.text || c.summary || '')
}

/**
 * Conflict warnings from the drift module's `conflictsForSession(root, config)` (built separately; skipped when missing,
 * when it fails, or when it does not answer before the deadline). Accepts strings or `{ message }` objects.
 * @param {string} root @param {any} config @param {() => Promise<any>} load @param {number} deadline
 * @returns {Promise<string[]>}
 */
export async function driftConflicts(root, config, load, deadline) {
  const remaining = deadline - Date.now()
  if (remaining < 50) return []
  const work = (async () => {
    const mod = await load()
    return typeof mod?.conflictsForSession === 'function' ? await mod.conflictsForSession(root, config) : null
  })().catch(() => null)
  /** @type {Promise<null>} */
  const timeout = new Promise((resolve) => { setTimeout(() => resolve(null), remaining).unref() })
  const result = await Promise.race([work, timeout])
  const list = Array.isArray(result) ? result : result?.conflicts
  return Array.isArray(list) ? list.map(describe).map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean) : []
}

export const STALE_HEADER = 'agentlore: the team context below is newer than your local CLAUDE.md; where they differ, follow this one'

/**
 * The note for rule and decision files agentlore skipped ('' when none): files over 64 KB (never read, so a huge file
 * cannot slow down the session start), symlinks, and anything that is not a regular file. Counts only: a file name
 * comes from the repository and is not shown to the agent.
 * @param {number} n
 */
export function skippedNote(n) {
  if (!n) return ''
  const files = n === 1 ? '1 rule or decision file in .agentlore/ was' : `${n} rule or decision files in .agentlore/ were`
  return `agentlore: ${files} skipped (over 64 KB, a symlink, or not a regular file), so the team context may be incomplete; \`npx ${PACKAGE} lint\` names ${n === 1 ? 'it' : 'them'}.`
}
export const CONFLICT_HEADER = 'agentlore: your local instructions conflict with team rules. Follow the team rule, or propose a change to .agentlore/ instead of working around it.'

/**
 * The team block, capped to `maxLines` lines (the last kept line says how much was cut). @param {string} markdown @param {number} maxLines
 */
export function capLines(markdown, maxLines) {
  const lines = markdown.split('\n')
  const max = Math.max(2, Math.floor(maxLines) || 200)
  if (lines.length <= max) return markdown
  return [...lines.slice(0, max - 1), `(${lines.length - max + 1} more lines in .agentlore/)`].join('\n')
}

/**
 * Most characters of `additionalContext`. Claude Code caps a hook's additionalContext at 10,000 characters and swaps
 * anything longer for a file path and a 2,000-character preview (https://code.claude.com/docs/en/hooks), so the block
 * is cut below that, at a line boundary, with a note.
 */
export const MAX_CONTEXT_CHARS = 9000
/** Most UTF-8 bytes of `additionalContext` (multi-byte text), far below what a pipe takes in one write. */
export const MAX_CONTEXT_BYTES = 24 * 1024

/** @param {string} s */
const fits = (s, chars, bytes) => s.length <= chars && Buffer.byteLength(s, 'utf8') <= bytes

/**
 * `text` cut at the last line boundary that keeps it (with a note line) within `chars` characters and `bytes` UTF-8
 * bytes. Unchanged when it already fits.
 * @param {string} text @param {number} [chars] @param {number} [bytes]
 */
export function capText(text, chars = MAX_CONTEXT_CHARS, bytes = MAX_CONTEXT_BYTES) {
  if (fits(text, chars, bytes)) return text
  const lines = text.split('\n')
  /** @param {number} kept */
  const note = (kept) => `(agentlore: ${lines.length - kept} more lines cut to keep this short; the full team context is in .agentlore/)`
  let lo = 0
  let hi = lines.length - 1
  while (lo < hi) { // the most lines that fit with the note
    const mid = Math.ceil((lo + hi) / 2)
    if (fits([...lines.slice(0, mid), note(mid)].join('\n'), chars, bytes)) lo = mid
    else hi = mid - 1
  }
  const out = [...lines.slice(0, lo), note(lo)].join('\n')
  return fits(out, chars, bytes) ? out : note(0).slice(0, chars)
}

// --- the one-time PR notice ----------------------------------------------------------------------------------------
// A background run (session end, post-commit) opens or updates a pull request under the developer's name. The next
// SessionStart tells the developer once, as a `systemMessage` (shown to the user, not to the model). It reads what the
// background command and promote already record (log.jsonl and state.json) and never calls gh, so it costs a few
// file reads. `notice.json` in the private state dir remembers the newest run already announced.

export const NOTICE_FILE = 'notice.json'
/** Runs older than this are never announced (the first SessionStart after an upgrade, a long holiday). */
export const NOTICE_MAX_AGE_MS = 7 * 24 * 3_600_000
/** Background promote results that pushed learnings to a branch. */
const PUSHED = new Set(['created', 'updated', 'pushed'])

/**
 * The complete lines in the last `bytes` of a file ([] when it is missing or unreadable).
 * @param {string} file @param {number} [bytes]
 */
export function tailLines(file, bytes = 64 * 1024) {
  /** @type {number|undefined} */
  let fd
  try {
    fd = openSync(file, 'r')
    const size = fstatSync(fd).size
    const len = Math.min(size, bytes)
    const buf = Buffer.alloc(len)
    readSync(fd, buf, 0, len, size - len)
    const lines = buf.toString('utf8').split('\n')
    if (len < size) lines.shift() // the first line is cut
    return lines.filter((l) => l.trim())
  } catch { return [] } finally {
    if (fd !== undefined) try { closeSync(fd) } catch {}
  }
}

/** @param {unknown} s */
const oneLine = (s) => String(s ?? '').replace(/[\u0000-\u001f\u007f\s]+/g, ' ').trim().slice(0, 300)

/**
 * The notice for background runs that pushed learnings since the last notice: `{ text, ts }` (ts = the newest run
 * announced), or null when there is nothing new.
 * @param {string} root @param {any} config @param {number} [now]
 * @returns {{ text: string, ts: string } | null}
 */
export function prNotice(root, config, now = Date.now()) {
  const dir = stateDir(root)
  const marker = readJson(join(dir, NOTICE_FILE), null)
  const since = Math.max(Date.parse(marker?.ts ?? '') || 0, now - NOTICE_MAX_AGE_MS)
  const runs = tailLines(join(dir, 'log.jsonl')).map((l) => { try { return JSON.parse(l) } catch { return null } })
    .filter((e) => e && typeof e === 'object' && PUSHED.has(e.promote) && Number(e.promoted) > 0 && Date.parse(e.ts) > since)
  if (!runs.length) return null
  const state = /** @type {Record<string, any>} */ (loadState(root))
  const n = runs.reduce((sum, e) => sum + Math.floor(Number(e.promoted)), 0)
  const learnings = `${n} learning${n === 1 ? '' : 's'}`
  const url = oneLine(state.openPr)
  const number = url.match(/\/(?:pull|merge_requests)\/(\d+)/)?.[1]
  const pr = `${config?.promote?.draft === false ? '' : 'draft '}PR${number ? ` #${number}` : ''}`
  let text
  if (url) {
    text = runs.some((e) => e.promote === 'created')
      ? `agentlore opened ${pr} with ${learnings} from your coding agent: ${url}`
      : `agentlore added ${learnings} from your coding agent to ${pr}: ${url}`
  } else {
    const branch = oneLine(state.openBranch) || 'a branch'
    const compare = oneLine(state.compareUrl)
    text = `agentlore pushed ${learnings} from your coding agent to ${branch} but could not open a PR${compare ? `; open it here: ${compare}` : ''}`
  }
  if (!marker) text += ` (preview the next one: npx ${PACKAGE} promote --dry-run; stop: npx ${PACKAGE} pause)`
  const ts = runs.map((e) => String(e.ts)).sort().at(-1) || new Date(now).toISOString()
  return { text: text.slice(0, 1000), ts }
}

/** Records that the runs up to `ts` were announced. @param {string} root @param {string} ts */
export const markNoticed = (root, ts) => writeJson(join(stateDir(root), NOTICE_FILE), { ts }, 0o600)

/**
 * SessionStart work. Never writes to the working tree: when the generated files are behind `.agentlore/`, the freshly
 * rendered team block goes into `additionalContext` instead, so the agent runs with the current rules and nothing on
 * disk changes. Conflict warnings from drift go into the same `additionalContext`. When a background run opened or
 * updated a PR since the last session, a one-time `systemMessage` tells the developer (not after a compaction, which
 * is not a moment the developer starts something). Also keeps the git post-commit hook (in .git/hooks, outside the
 * working tree) in sync with `hooks.gitPostCommit`.
 * Returns the hook's stdout (the JSON object), or '' when there is nothing to say.
 * With `readOnly` (`hook session-start --read-only`, what `agentlore doctor` runs) the output is the same, but the
 * notice is not recorded as shown and the git post-commit hook is left as it is.
 * @param {string} root @param {{ deadline?: number, loadDrift?: () => Promise<any>, source?: string, readOnly?: boolean }} [opts]
 */
export async function sessionStart(root, opts = {}) {
  const deadline = opts.deadline ?? Date.now() + START_BUDGET_MS
  const config = loadConfig(root)
  /** @type {{ text: string, ts: string } | null} */
  let notice = null
  if (opts.source !== 'compact') { try { notice = prNotice(root, config) } catch {} }
  /** @type {string} */
  let stale = ''
  // Rule and decision files over 64 KB are never read (MAX_FILE_BYTES in src/model.js); the note says so.
  let skipped = ''
  try {
    const { listSkipped } = await import('../model.js')
    skipped = skippedNote(listSkipped(root, { links: false }).length)
  } catch {}
  try {
    const { compile, renderBlock } = await import('../compile.js')
    if (compile(root, config, { check: true }).outOfDate.length) {
      stale = `${STALE_HEADER}\n${capLines(renderBlock(root, config).markdown, Number(config.budget?.maxLines) || 200)}`
    }
  } catch {}
  if (!opts.readOnly) { try { await syncPostCommitHook(root, config.hooks?.gitPostCommit === true) } catch {} }
  const conflicts = await driftConflicts(root, config, opts.loadDrift || (() => import('./drift.js')), deadline)
  let warn = ''
  if (conflicts.length) {
    const lines = conflicts.slice(0, 3).map((c) => (/^agentlore:/.test(c) ? c : `agentlore: ${c}`).slice(0, 260))
    warn = capText([CONFLICT_HEADER, ...lines].join('\n'))
  }
  // The conflict lines and the skipped note are short and always kept; the team block gets the rest of the room.
  const kept = [warn, skipped].filter(Boolean).join('\n\n')
  if (stale) {
    const room = kept ? 2 : 0
    stale = capText(stale, MAX_CONTEXT_CHARS - kept.length - room, MAX_CONTEXT_BYTES - Buffer.byteLength(kept, 'utf8') - room)
  }
  const parts = [stale, warn, skipped].filter(Boolean)
  /** @type {Record<string, any>} */
  const out = {}
  if (notice && opts.readOnly) out.systemMessage = notice.text
  else if (notice) {
    try { markNoticed(root, notice.ts); out.systemMessage = notice.text } catch {} // never repeat a notice it could not record
  }
  if (parts.length) out.hookSpecificOutput = { hookEventName: 'SessionStart', additionalContext: parts.join('\n\n') }
  return Object.keys(out).length ? JSON.stringify(out) : ''
}

/** Silences console/stream output for the rest of this process; the hook writes its one line with writeFully. */
function mute() {
  const noop = /** @type {any} */ (() => true)
  try { process.stdout.write = noop; process.stderr.write = noop } catch {}
  try { for (const k of ['log', 'info', 'warn', 'error', 'debug']) /** @type {any} */ (console)[k] = () => {} } catch {}
  process.on('uncaughtException', () => {})
  process.on('unhandledRejection', () => {})
  process.on('warning', () => {})
}

/** @param {string[]} args @param {any} ctx @returns {Promise<number>} */
export async function run(args, ctx) {
  // Loop guards: a nested `claude -p` run by the transcript extractor (AGENTLORE_NESTED), or anything our own background
  // job starts (AGENTLORE_BACKGROUND), never triggers agentlore again.
  if (process.env.AGENTLORE_NESTED || process.env.AGENTLORE_BACKGROUND) return 0
  const started = Date.now()
  mute()
  try {
    const event = args[0]
    if (!EVENTS.includes(event)) return 0
    const payload = event === 'post-commit' ? {} : parsePayload(await readStdin(process.stdin, 200))
    const cwd = (typeof payload.cwd === 'string' && payload.cwd) || process.env.CLAUDE_PROJECT_DIR || ctx.cwd
    const root = findRoot(cwd)
    if (!root || !hasConfig(root)) return 0
    if (event === 'session-start') {
      const source = typeof payload.source === 'string' ? payload.source : ''
      const readOnly = Boolean(ctx.flags?.['read-only'])
      const text = await sessionStart(root, { deadline: started + START_BUDGET_MS, source, readOnly })
      if (text) writeFully(1, text + '\n') // all of it, also on a non-blocking pipe
      setTimeout(() => process.exit(0), 50).unref() // do not wait for a slow drift check to settle
    } else {
      const { isPaused } = await import('./resume.js')
      if (isPaused(root)) return 0 // this developer paused agentlore here (agentlore pause, or AGENTLORE_AUTO=0)
      spawnBackground(event, root, event === 'session-end' ? payload.transcript_path : '')
    }
  } catch {}
  return 0
}
