// agentlore resume: turns background capture and promote back on for you in this repo.
import { loadState, saveState } from '../inbox.js'

/** @param {string[]} args @param {any} ctx @returns {Promise<number>} */
export async function run(args, ctx) {
  const state = loadState(ctx.root)
  const was = Boolean(state.paused)
  delete state.paused
  delete state.pausedAt
  saveState(ctx.root, state)
  ctx.emit({ paused: false, changed: was })
  ctx.out(was ? 'agentlore: resumed; learnings flow to the team again' : 'agentlore: not paused')
  return 0
}

/** True when this developer paused agentlore here, or set AGENTLORE_AUTO=0. @param {string} root */
export function isPaused(root) {
  if (process.env.AGENTLORE_AUTO === '0') return true
  try { return Boolean(loadState(root).paused) } catch { return false }
}
