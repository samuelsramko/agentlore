// agentlore uninstall: removes what init and compile set up. Team rules in .agentlore/ stay unless --purge.
import { existsSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { BEGIN, END } from '../compile.js'
import { stateDir } from '../paths.js'
import { writeFileAtomic } from '../util.js'

const USAGE = `Usage: agentlore uninstall [--dry-run] [--purge]

Removes the agentlore hooks from .claude/settings.json, the CI workflow, the generated blocks and files,
and the git post-commit hook. Your rules in .agentlore/ stay; --purge removes them and your local inbox too.`

const OWN_HOOK = /\bagentlore(?:@\S+|\.js)?\s+hook\b/
const BLOCK_FILES = ['CLAUDE.md', 'AGENTS.md', '.github/copilot-instructions.md']
const WORKFLOW = '.github/workflows/agentlore.yml'
const SETTINGS = '.claude/settings.json'

/** @param {any} v */
const isObject = (v) => v && typeof v === 'object' && !Array.isArray(v)

/** Removes agentlore hook entries; returns the new JSON text or null if nothing changed. @param {string} text */
export function withoutHooks(text) {
  let data
  try { data = JSON.parse(text) } catch { return null }
  if (!isObject(data) || !isObject(data.hooks)) return null
  let removed = 0
  for (const [event, groups] of Object.entries(data.hooks)) {
    if (!Array.isArray(groups)) continue
    const kept = []
    for (const g of groups) {
      if (!isObject(g) || !Array.isArray(g.hooks)) { kept.push(g); continue }
      const hooks = g.hooks.filter((h) => !(isObject(h) && typeof h.command === 'string' && OWN_HOOK.test(h.command)))
      removed += g.hooks.length - hooks.length
      if (hooks.length) kept.push({ ...g, hooks })
    }
    if (kept.length) data.hooks[event] = kept
    else delete data.hooks[event]
  }
  if (!removed) return null
  if (!Object.keys(data.hooks).length) delete data.hooks
  const indent = (text.match(/\n([ \t]+)"/) || [, '  '])[1]
  return JSON.stringify(data, null, indent) + '\n'
}

/** Removes the marked block; returns '' when nothing else is left. @param {string} text */
export function withoutBlock(text) {
  const s = text.indexOf(BEGIN)
  const e = text.indexOf(END)
  if (s === -1 || e < s) return null
  const out = (text.slice(0, s).replace(/\s*$/, '') + '\n' + text.slice(e + END.length).replace(/^\s*\n/, '')).replace(/^\s+$/, '')
  return out.trim() ? out.replace(/\n{3,}$/, '\n') : ''
}

/** @param {string[]} args @param {any} ctx @returns {Promise<number>} */
export async function run(args, ctx) {
  const flags = ctx.flags || {}
  if (flags.help) { ctx.out(USAGE); return 0 }
  const { root } = ctx
  const dry = Boolean(flags['dry-run'])
  /** @type {string[]} */
  const removed = []
  /** @type {string[]} */
  const edited = []

  /** @param {string} rel */
  const del = (rel) => { if (!existsSync(join(root, rel))) return; if (!dry) rmSync(join(root, rel), { recursive: true, force: true }); removed.push(rel) }
  /** @param {string} rel @param {string} text */
  const put = (rel, text) => { if (!dry) writeFileAtomic(join(root, rel), text); edited.push(rel) }

  const settingsFile = join(root, SETTINGS)
  if (existsSync(settingsFile)) {
    const next = withoutHooks(readFileSync(settingsFile, 'utf8'))
    if (next !== null) put(SETTINGS, next)
  }
  const wf = join(root, WORKFLOW)
  if (existsSync(wf) && readFileSync(wf, 'utf8').includes('agentlore')) del(WORKFLOW)
  for (const rel of BLOCK_FILES) {
    const file = join(root, rel)
    if (!existsSync(file)) continue
    const next = withoutBlock(readFileSync(file, 'utf8'))
    if (next === null) continue
    if (next === '') del(rel)
    else put(rel, next)
  }
  for (const [dir, re] of [['.cursor/rules', /^agentlore(-.*)?\.mdc$/], ['.windsurf/rules', /^agentlore\.md$/]]) {
    const abs = join(root, /** @type {string} */ (dir))
    if (!existsSync(abs)) continue
    for (const f of readdirSync(abs)) if (/** @type {RegExp} */ (re).test(f)) del(`${dir}/${f}`)
  }
  let gitHook = 'unchanged'
  if (!dry) {
    try { gitHook = await (await import('./hook.js')).syncPostCommitHook(root, false) } catch {}
  }
  if (flags.purge) {
    del('.agentlore')
    if (!dry) { try { rmSync(stateDir(root), { recursive: true, force: true }) } catch {} }
  }

  ctx.emit({ dryRun: dry, removed, edited, gitHook, purged: Boolean(flags.purge) })
  if (!removed.length && !edited.length && gitHook !== 'removed') { ctx.out('agentlore: nothing to uninstall'); return 0 }
  const verb = dry ? 'would' : 'did'
  if (edited.length) ctx.out(`agentlore ${verb} edit ${edited.join(', ')}`)
  if (removed.length) ctx.out(`agentlore ${verb} remove ${removed.join(', ')}`)
  if (gitHook === 'removed') ctx.out('agentlore removed the git post-commit hook')
  if (!dry) ctx.out(flags.purge ? 'commit the changes to finish' : 'commit the changes to finish; your rules stay in .agentlore/ (use --purge to remove them)')
  return 0
}
