// agentlore status: inbox size, last capture and promote, your last agentlore PR and its state, hook installation, the
// last background run, and why auto-promote cannot run when it cannot (paused, turned off, .agentlore/ not on the base
// branch yet, gh missing, or a failing run). It changes nothing; its only network call is one `gh pr view` with a short
// timeout, and a failing gh just leaves the PR state unknown.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PACKAGE } from '../cli.js'
import { hasConfig } from '../config.js'
import { listCandidates, loadState } from '../inbox.js'
import { configFile, stateDir, tildify } from '../paths.js'
import { scrub } from '../scrub.js'
import { GH_ENV } from '../git.js'
import { readJson, run as exec, which } from '../util.js'
import { ERROR_BACKOFF_MS } from './promote.js'
import { ENV_PAUSE_HINT, pauseState } from './resume.js'

/** `gh pr view` must not hold status up. */
const GH_TIMEOUT_MS = 4000
/** Skip reasons of promote --auto that need the developer, with what to do about them. */
export const SKIP_HINTS = /** @type {Record<string, string>} */ ({
  'gh not found': 'install the GitHub CLI or run agentlore promote',
  'no origin remote': 'add an origin remote or run agentlore promote',
})

/**
 * Where the agentlore Claude Code hooks are configured for this repo.
 * @param {string} root
 * @returns {{ sessionStart: string[], sessionEnd: string[] }} settings files (relative) that contain each hook
 */
export function claudeHooks(root) {
  const found = { sessionStart: /** @type {string[]} */ ([]), sessionEnd: /** @type {string[]} */ ([]) }
  for (const rel of ['.claude/settings.json', '.claude/settings.local.json']) {
    const hooks = readJson(join(root, rel), null)?.hooks
    if (!hooks || typeof hooks !== 'object') continue
    /** @param {string} event @param {string} sub */
    const has = (event, sub) => (Array.isArray(hooks[event]) ? hooks[event] : []).some((/** @type {any} */ m) =>
      (Array.isArray(m?.hooks) ? m.hooks : []).some((/** @type {any} */ h) => typeof h?.command === 'string' && h.command.includes('agentlore') && h.command.includes(sub)))
    if (has('SessionStart', 'session-start')) found.sessionStart.push(rel)
    if (has('SessionEnd', 'session-end')) found.sessionEnd.push(rel)
  }
  return found
}

/** @param {string} root */
async function postCommitInstalled(root) {
  try {
    const git = await import('../git.js')
    const file = join(git.commonDir(root), 'hooks', 'post-commit')
    return existsSync(file) && readFileSync(file, 'utf8').includes('# agentlore:post-commit')
  } catch { return false }
}

/** The last entries of log.jsonl, oldest first ([] when there is none). @param {string} root @returns {Record<string, any>[]} */
export function readLog(root) {
  try {
    return readFileSync(join(stateDir(root), 'log.jsonl'), 'utf8').trim().split('\n').slice(-50)
      .map((l) => { try { return JSON.parse(l) } catch { return null } })
      .filter((e) => e && typeof e === 'object' && !Array.isArray(e))
  } catch { return [] }
}

/**
 * Splits a logged run's error into the promote part and the rest. The background run joins its errors with '; ',
 * capture's first and promote's last, each with its prefix.
 * @param {Record<string, any> | null} entry @returns {{ promote: string, other: string }}
 */
export function splitRunError(entry) {
  const e = typeof entry?.error === 'string' ? entry.error : ''
  if (e.startsWith('promote: ')) return { promote: e.slice(9), other: '' }
  const i = e.indexOf('; promote: ')
  return i === -1 ? { promote: '', other: e } : { promote: e.slice(i + 11), other: e.slice(0, i) }
}

/** @param {string} root @param {string[]} args */
const gitOk = (root, args) => exec('git', args, { cwd: root, timeout: 5000, env: { GIT_OPTIONAL_LOCKS: '0' } })

/**
 * Where .agentlore/ stands on the base branch, from the remote-tracking ref as of the last fetch (never fetches):
 * `origin` (the remote URL, '' without one), `base` (the branch name), `fetched` (refs/remotes/origin/<base> exists)
 * and `reached` (it has .agentlore/config.json).
 * @param {string} root @param {any} config
 * @returns {{ origin: string, base: string, fetched: boolean, reached: boolean }}
 */
export function baseState(root, config) {
  const remote = gitOk(root, ['config', '--get', 'remote.origin.url'])
  if (remote.code !== 0 || !remote.stdout.trim()) return { origin: '', base: '', fetched: false, reached: false }
  const configured = config?.promote?.base
  let base = typeof configured === 'string' ? configured.trim() : ''
  if (!base) {
    const head = gitOk(root, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'])
    base = (head.code === 0 && head.stdout.trim().replace(/^origin\//, '')) || 'main'
  }
  const ref = `refs/remotes/origin/${base}`
  const fetched = gitOk(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).code === 0
  const reached = fetched && gitOk(root, ['cat-file', '-e', `${ref}:.agentlore/config.json`]).code === 0
  return { origin: remote.stdout.trim(), base, fetched, reached }
}

/**
 * `origin/<base>` while .agentlore/ has not reached the base branch, so auto-promote cannot run; null otherwise.
 * Status never fetches: it reads the remote-tracking ref as of the last fetch (every promote run fetches it), and
 * before any fetch it goes by the last promote error.
 * @param {string} root @param {any} config @param {string} lastError
 * @returns {string | null}
 */
export function waitingForBase(root, config, lastError) {
  const b = baseState(root, config)
  if (!b.origin) return null
  if (b.fetched) return b.reached ? null : `origin/${b.base}`
  const m = /is not set up on (origin\/\S+) yet/.exec(lastError)
  return m ? m[1] : null
}

/**
 * The state of the PR at `url` as gh reports it: 'open', 'merged' or 'closed'; null without gh, or when gh fails or is
 * slow. Never throws.
 * @param {string} root @param {string} url @returns {'open'|'merged'|'closed'|null}
 */
export function prState(root, url) {
  if (!/^https?:\/\//.test(url) || !which('gh')) return null
  const r = exec('gh', ['pr', 'view', url, '--json', 'state'], { cwd: root, timeout: GH_TIMEOUT_MS, env: GH_ENV })
  if (r.code !== 0) return null
  try {
    const s = String(JSON.parse(r.stdout)?.state || '').toLowerCase()
    return s === 'open' || s === 'merged' || s === 'closed' ? s : null
  } catch { return null }
}

/** @param {string} [iso] */
const when = (iso) => (iso ? iso.slice(0, 16).replace('T', ' ') + ' UTC' : 'never')

/** @param {string} s */
const clean = (s) => scrub(String(s).split('\n')[0]).text.slice(0, 200)

/** @param {string[]} args @param {any} ctx @returns {Promise<number>} */
export async function run(args, ctx) {
  const root = ctx.root
  if (!hasConfig(root)) {
    // Nothing else applies before init; and nothing here creates the local state directory.
    if (existsSync(configFile(root))) {
      ctx.err('agentlore: .agentlore/config.json is not valid JSON; fix it and run again')
      ctx.emit({ initialized: false, error: 'invalid-config' })
      return 2
    }
    ctx.out(`agentlore: not set up in this repo; run \`npx ${PACKAGE} init\``)
    ctx.emit({ initialized: false })
    return 0
  }

  const cfg = ctx.config?.promote || {}
  const autoPromote = cfg.auto !== false
  const state = /** @type {Record<string, any>} */ (loadState(root))
  const promoted = new Set(state.promoted || [])
  const inbox = listCandidates(root).filter((c) => !promoted.has(c.fingerprint)).length
  const pause = pauseState(root)
  const hooks = claudeHooks(root)
  const log = readLog(root)
  const lastRun = log.length ? log[log.length - 1] : null
  // The newest run that got as far as promote (a run skipped because another held the lock did not).
  const promoteRun = [...log].reverse().find((e) => typeof e.promote === 'string' || splitRunError(e).promote) || null
  const runError = splitRunError(promoteRun).promote
  const stateError = state.promoteError && typeof state.promoteError === 'object' ? state.promoteError : null

  // When the next session end may promote: after promote.minIntervalHours since the last promote (or the PR filling
  // up), and an hour after a failed run.
  const hours = Number(cfg.minIntervalHours) || 0
  const last = Math.max(Date.parse(state.lastPromote || '') || 0, Date.parse(state.prFullAt || '') || 0)
  const errAt = Date.parse(stateError?.ts || '') || 0
  const nextMs = Math.max(last ? last + hours * 3_600_000 : 0, errAt ? errAt + ERROR_BACKOFF_MS : 0)
  const nextAutoPromote = autoPromote && !pause.paused && nextMs > Date.now() ? new Date(nextMs).toISOString() : null

  const waitingFor = waitingForBase(root, ctx.config, runError || String(stateError?.message || ''))

  // Why auto-promote is not running, most fundamental first; '' when it runs on schedule.
  /** @type {'paused'|'off'|'waiting'|'skipped'|'failed'|''} */
  let blocked = ''
  let note = ''
  const skip = typeof promoteRun?.promote === 'string' && promoteRun.promote.startsWith('skipped: ') ? promoteRun.promote.slice(9) : ''
  const stillSkipped = skip === 'gh not found' ? !which('gh')
    : skip === 'no origin remote' ? !gitOk(root, ['config', '--get', 'remote.origin.url']).stdout.trim() : false
  if (pause.paused) {
    blocked = 'paused'
    note = pause.byPause ? `paused for you (agentlore resume${pause.byEnv ? '; also unset AGENTLORE_AUTO=0' : ''})` : `paused for you (${ENV_PAUSE_HINT})`
  } else if (!autoPromote) {
    blocked = 'off'
    note = 'auto-promote is off (promote.auto: false)'
  } else if (waitingFor) {
    blocked = 'waiting'
    note = `waiting for .agentlore/ to reach ${waitingFor} (push it, or merge the PR that adds it)`
  } else if (stillSkipped) {
    blocked = 'skipped'
    note = `auto-promote skipped: ${skip} (${SKIP_HINTS[skip]})`
  } else if (stateError) {
    blocked = 'failed'
    const message = runError || clean(stateError.message || 'unknown error')
    note = `auto-promote failed: ${message} (${nextAutoPromote ? `next try after ${when(nextAutoPromote)}` : 'next try at the next session end'}, or run agentlore promote)`
  } else {
    note = nextAutoPromote ? `next auto-promote after ${when(nextAutoPromote)}` : 'auto-promote at the next session end'
  }

  const openPr = typeof state.openPr === 'string' && state.openPr ? state.openPr : null
  const result = {
    initialized: true,
    inbox,
    lastCapture: state.lastCapture || null,
    lastPromote: state.lastPromote || null,
    openPr,
    /** The PR's state from gh ('open', 'merged', 'closed'); null without gh or when gh fails. */
    prState: openPr ? prState(root, openPr) : null,
    branch: state.openBranch || null,
    compareUrl: state.compareUrl || null,
    autoPromote,
    paused: pause.paused,
    pausedBy: pause.byPause ? 'agentlore pause' : pause.byEnv ? 'AGENTLORE_AUTO=0' : null,
    pausedAt: pause.since,
    /** ISO time after which the next session end may promote; null when due now, paused or turned off. */
    nextAutoPromote,
    /** Why auto-promote does not run: paused, off, waiting (for .agentlore/ on the base branch), skipped, failed; null when it does. */
    blocked: blocked || null,
    waitingFor,
    autoPromoteNote: note,
    hooks: { ...hooks, postCommit: await postCommitInstalled(root) },
    lastRun,
    lastError: stateError,
    stateDir: tildify(stateDir(root)),
  }
  if (ctx.json) { ctx.emit(result); return 0 }

  const out = ctx.out
  out(`inbox: ${inbox} learning${inbox === 1 ? '' : 's'} waiting; ${note}`)
  out(`last capture: ${when(result.lastCapture)}; last promote: ${when(result.lastPromote)}`)
  if (openPr) {
    const s = result.prState
    out(s === 'open' ? `open PR: ${openPr}` : s === 'merged' ? `last PR merged: ${openPr}`
      : s === 'closed' ? `last PR closed without merging: ${openPr}` : `last PR opened: ${openPr}`)
  } else if (result.compareUrl) out(`branch pushed without a PR: ${result.compareUrl}`)
  const start = hooks.sessionStart.length ? `SessionStart (${hooks.sessionStart.join(', ')})` : 'SessionStart missing'
  const end = hooks.sessionEnd.length ? `SessionEnd (${hooks.sessionEnd.join(', ')})` : 'SessionEnd missing'
  out(`hooks: ${start}, ${end}; git post-commit ${result.hooks.postCommit ? 'on' : 'off'}`)
  const lr = lastRun
  if (lr) {
    // The promote part of the error is already in the inbox line when that line explains it.
    const parts = splitRunError(lr)
    const error = (blocked === 'failed' || blocked === 'waiting') && lr === promoteRun ? parts.other : (lr.error ? String(lr.error) : '')
    out(`last run: ${when(lr.ts)} ${lr.event}${lr.skipped ? ` (skipped: ${lr.skipped})` : `, captured ${lr.captured ?? 0}, promoted ${lr.promoted ?? 0}`}${error ? `; error: ${error}` : ''}`)
  }
  return 0
}
