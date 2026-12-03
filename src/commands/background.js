// agentlore background (internal): what the session-end and post-commit hooks start, detached.
// Takes the lock, removes worktrees left by runs that died, runs capture --auto, then promote --auto, appends one line
// to log.jsonl and releases the lock. Every error ends up in the log; nothing is printed and the exit code is always 0.
// SIGTERM, SIGHUP, SIGINT and the watchdog remove the temporary worktree and release the lock before exiting.
import { setPriority } from 'node:os'
import { parseArgs } from '../cli.js'
import { loadConfig } from '../config.js'
import { removeActiveWorktrees, sweepWorktrees } from '../git.js'
import { acquireLock, listCandidates, logRun, releaseLock } from '../inbox.js'
import { scrub } from '../scrub.js'

/** Whole-run limit; the lock goes stale after 10 minutes anyway. */
const WATCHDOG_MS = 9 * 60_000
const SIGNALS = /** @type {const} */ (['SIGTERM', 'SIGHUP', 'SIGINT'])

/** Short, scrubbed error text for the log (never candidate text). @param {unknown} e */
const short = (e) => scrub((e instanceof Error ? e.message : String(e)).split('\n')[0]).text.slice(0, 200)

/** @param {string} root */
const inboxSize = (root) => { try { return listCandidates(root).length } catch { return 0 } }

/** @param {string[]} args @param {any} ctx @returns {Promise<number>} */
export async function run(args, ctx) {
  if (process.env.AGENTLORE_NESTED) return 0 // inside a nested `claude -p` from capture: never start another run
  const flags = { ...(ctx.flags || {}), ...parseArgs(args).flags }
  const root = ctx.root
  if (!root) return 0
  try { if ((await import('./resume.js')).isPaused(root)) return 0 } catch {}
  const event = typeof flags.event === 'string' ? flags.event : 'manual'
  const transcript = typeof flags.transcript === 'string' ? flags.transcript : ''
  try { setPriority(10) } catch {}

  let locked = false
  try { locked = acquireLock(root) } catch {}
  if (!locked) {
    try { logRun(root, { event, captured: 0, promoted: 0, error: null, skipped: 'locked' }) } catch {}
    return 0
  }

  /** @type {{ event: string, captured: number, promoted: number, promote?: string, error: string|null }} */
  const entry = { event, captured: 0, promoted: 0, error: null }
  /** @type {string[]} */
  const errors = []
  let done = false
  /** Stops the run now: removes the temporary worktree, logs, releases the lock, exits 0. @param {string} why */
  const stop = (why) => {
    if (done) return
    done = true
    try { removeActiveWorktrees() } catch {}
    try { logRun(root, { ...entry, error: why }) } catch {}
    try { releaseLock(root) } catch {}
    process.exit(0)
  }
  const watchdog = setTimeout(() => stop('timeout after 9 minutes'), WATCHDOG_MS)
  watchdog.unref()
  /** @param {NodeJS.Signals} sig */
  const onSignal = (sig) => stop(`stopped by ${sig}`)
  for (const s of SIGNALS) process.on(s, onSignal)
  // A run killed with SIGKILL (or a crash, or a reboot) leaves its worktree behind: remove such leftovers first.
  try { sweepWorktrees(root) } catch {}

  const noop = () => {}
  /** @param {Record<string, any>} extra */
  const quietCtx = (extra) => ({ ...ctx, json: false, quiet: true, out: noop, err: noop, emit: noop, flags: { ...extra } })
  try {
    const before = inboxSize(root)
    try {
      const capture = await import('./capture.js')
      const capArgs = ['--auto', ...(transcript ? ['--transcript', transcript] : [])]
      const code = await capture.run(capArgs, quietCtx({ auto: true, ...(transcript ? { transcript } : {}) }))
      if (typeof code === 'number' && code > 1) errors.push(`capture exited ${code}`)
    } catch (e) { errors.push(`capture: ${short(e)}`) }
    entry.captured = Math.max(0, inboxSize(root) - before)

    try {
      const { promote } = await import('./promote.js')
      const r = await promote(root, loadConfig(root), { auto: true })
      entry.promote = r.status === 'skipped' ? `skipped: ${r.reason}` : r.status
      if (['created', 'updated', 'pushed', 'local'].includes(r.status)) entry.promoted = r.items.filter((i) => i.action !== 'known').length
      if (r.error) errors.push(`promote: ${short(r.error)}`)
    } catch (e) { errors.push(`promote: ${short(e)}`) }
  } finally {
    clearTimeout(watchdog)
    if (!done) {
      done = true
      entry.error = errors.length ? errors.join('; ').slice(0, 400) : null
      try { logRun(root, entry) } catch {}
      try { releaseLock(root) } catch {}
    }
    for (const s of SIGNALS) process.removeListener(s, onSignal)
  }
  return 0
}
