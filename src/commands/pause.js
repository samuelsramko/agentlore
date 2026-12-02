// agentlore pause: stops background capture and promote for you in this repo. Your agent still gets the team context.
import { loadState, saveState } from '../inbox.js'
import { nowIso } from '../util.js'

/** @param {string[]} args @param {any} ctx @returns {Promise<number>} */
export async function run(args, ctx) {
  const state = loadState(ctx.root)
  const was = Boolean(state.paused)
  state.paused = true
  state.pausedAt = state.pausedAt && was ? state.pausedAt : nowIso()
  saveState(ctx.root, state)
  ctx.emit({ paused: true, changed: !was })
  ctx.out(was ? 'agentlore: already paused here' : 'agentlore: paused for you in this repo; your agent still gets the team context. Resume with: agentlore resume')
  return 0
}
