// agentlore status: inbox size, last capture and promote, the open PR, hook installation, and the last background run.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { hasConfig } from '../config.js'
import { listCandidates, loadState } from '../inbox.js'
import { stateDir, tildify } from '../paths.js'
import { readJson } from '../util.js'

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

/** @param {string} root @returns {Record<string, any> | null} */
function lastRun(root) {
  try {
    const lines = readFileSync(join(stateDir(root), 'log.jsonl'), 'utf8').trim().split('\n')
    return JSON.parse(lines[lines.length - 1])
  } catch { return null }
}

/** @param {string} [iso] */
const when = (iso) => (iso ? iso.slice(0, 16).replace('T', ' ') + ' UTC' : 'never')

/** @param {string[]} args @param {any} ctx @returns {Promise<number>} */
export async function run(args, ctx) {
  const root = ctx.root
  const cfg = ctx.config?.promote || {}
  const state = /** @type {Record<string, any>} */ (loadState(root))
  const promoted = new Set(state.promoted || [])
  const inbox = listCandidates(root).filter((c) => !promoted.has(c.fingerprint)).length
  const hours = Number(cfg.minIntervalHours) || 0
  const next = state.lastPromote ? new Date(Date.parse(state.lastPromote) + hours * 3_600_000).toISOString() : ''
  const hooks = claudeHooks(root)
  const result = {
    initialized: hasConfig(root),
    inbox,
    lastCapture: state.lastCapture || null,
    lastPromote: state.lastPromote || null,
    openPr: state.openPr || null,
    branch: state.openBranch || null,
    compareUrl: state.compareUrl || null,
    autoPromote: cfg.auto !== false,
    /** ISO time after which the next session end may promote; null when due now or turned off. */
    nextAutoPromote: cfg.auto !== false && next && Date.parse(next) > Date.now() ? next : null,
    hooks: { ...hooks, postCommit: await postCommitInstalled(root) },
    lastRun: lastRun(root),
    lastError: state.promoteError || null,
    stateDir: tildify(stateDir(root)),
  }
  if (ctx.json) { ctx.emit(result); return 0 }

  const out = ctx.out
  if (!result.initialized) out('agentlore: not set up in this repo; run `npx agentlore init`')
  const auto = !result.autoPromote ? 'auto-promote is off (promote.auto: false)'
    : result.nextAutoPromote ? `next auto-promote after ${when(result.nextAutoPromote)}` : 'auto-promote at the next session end'
  out(`inbox: ${inbox} learning${inbox === 1 ? '' : 's'} waiting; ${auto}`)
  out(`last capture: ${when(result.lastCapture)}; last promote: ${when(result.lastPromote)}`)
  if (result.openPr) out(`open PR: ${result.openPr}`)
  else if (result.compareUrl) out(`branch pushed without a PR: ${result.compareUrl}`)
  const start = hooks.sessionStart.length ? `SessionStart (${hooks.sessionStart.join(', ')})` : 'SessionStart missing'
  const end = hooks.sessionEnd.length ? `SessionEnd (${hooks.sessionEnd.join(', ')})` : 'SessionEnd missing'
  out(`hooks: ${start}, ${end}; git post-commit ${result.hooks.postCommit ? 'on' : 'off'}`)
  const lr = result.lastRun
  if (lr) out(`last run: ${when(lr.ts)} ${lr.event}${lr.skipped ? ` (skipped: ${lr.skipped})` : `, captured ${lr.captured ?? 0}, promoted ${lr.promoted ?? 0}`}${lr.error ? `; error: ${lr.error}` : ''}`)
  return 0
}
