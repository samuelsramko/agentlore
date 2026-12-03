// agentlore resume: turns background capture and promote back on for you in this repo.
import { loadState, saveState } from '../inbox.js'

/** How to undo a pause that comes from the environment rather than from `agentlore pause`. */
export const ENV_PAUSE_HINT = 'AGENTLORE_AUTO=0 is set in your environment; unset it to resume'

/** @param {string[]} args @param {any} ctx @returns {Promise<number>} */
export async function run(args, ctx) {
  const state = loadState(ctx.root)
  const was = Boolean(state.paused)
  delete state.paused
  delete state.pausedAt
  saveState(ctx.root, state)
  const env = process.env.AGENTLORE_AUTO === '0'
  ctx.emit({ paused: env, changed: was, pausedBy: env ? 'AGENTLORE_AUTO=0' : null })
  if (env) ctx.out(`agentlore: ${was ? 'resumed here, but still' : 'still'} paused: ${ENV_PAUSE_HINT}`)
  else ctx.out(was ? 'agentlore: resumed; learnings flow to the team again' : 'agentlore: not paused')
  return 0
}

/**
 * Whether background capture and promote are paused for this developer here, and how: `agentlore pause` (byPause,
 * kept in the local state) or AGENTLORE_AUTO=0 (byEnv). Both can hold at once.
 * @param {string} root @returns {{ paused: boolean, byPause: boolean, byEnv: boolean, since: string | null }}
 */
export function pauseState(root) {
  const byEnv = process.env.AGENTLORE_AUTO === '0'
  let byPause = false
  let since = null
  try {
    const s = /** @type {Record<string, any>} */ (loadState(root))
    byPause = Boolean(s.paused)
    if (byPause && typeof s.pausedAt === 'string') since = s.pausedAt
  } catch {}
  return { paused: byPause || byEnv, byPause, byEnv, since }
}

/** True when this developer paused agentlore here, or set AGENTLORE_AUTO=0. @param {string} root */
export function isPaused(root) {
  if (process.env.AGENTLORE_AUTO === '0') return true
  try { return Boolean(loadState(root).paused) } catch { return false }
}
