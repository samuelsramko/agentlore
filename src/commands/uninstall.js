// agentlore uninstall: removes what init and compile set up. Team rules in .agentlore/ stay unless --purge.
import { existsSync, lstatSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { findBlock } from '../compile.js'
import { stateDir } from '../paths.js'
import { SETTINGS, removeHooks } from '../settings.js'
import { resolveInside, safeWrite } from '../util.js'
import { WORKFLOW, isGeneratedWorkflow } from './init.js'

// Usage and --help live in src/cli.js, which handles them before any command runs.

const BLOCK_FILES = ['CLAUDE.md', 'AGENTS.md', '.github/copilot-instructions.md']

/**
 * Removes agentlore's hook entries as a text edit (everything else stays byte for byte); returns the new text, or null
 * if there were none. Throws when they cannot be removed without rewriting the file.
 * @param {string} text
 */
export const withoutHooks = (text) => removeHooks(text)

/**
 * Removes the generated block, found the way compile finds it (`findBlock`: the first BEGIN line to the last END line;
 * a marker inside a line or a fenced code block is not a boundary). Text before and after it stays, one blank line
 * apart. Returns null when there is no block and '' when nothing else is left.
 * @param {string} text
 */
export function withoutBlock(text) {
  const at = findBlock(text)
  if (!at) return null
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const before = text.slice(0, at.start).trimEnd()
  const after = text.slice(at.end).replace(/^(?:[ \t]*\r?\n)+/, '') // the rest of the END line, then blank lines
  if (!after.trim()) return before ? before + eol : ''
  return before ? before + eol + eol + after : after
}

/** @param {string[]} args @param {any} ctx @returns {Promise<number>} */
export async function run(args, ctx) {
  const flags = ctx.flags || {}
  const { root } = ctx
  const dry = Boolean(flags['dry-run'])
  /** @type {string[]} */
  const removed = []
  /** @type {string[]} */
  const edited = []
  /** @type {Array<{ path: string, reason: string }>} */
  const kept = []
  /** @param {unknown} e */
  const why = (e) => (e instanceof Error ? e.message : String(e))

  /**
   * Deletes rel (a symlink itself, never what it points to), unless a directory on its path links out of the repo.
   * @param {string} rel
   */
  const del = (rel) => {
    let dir
    try { dir = resolveInside(root, dirname(join(root, rel))) } catch (e) { kept.push({ path: rel, reason: why(e) }); return }
    const file = join(dir, basename(rel))
    try { lstatSync(file) } catch { return } // missing (a dangling symlink still counts as present)
    if (!dry) rmSync(file, { recursive: true, force: true })
    removed.push(rel)
  }
  /** Writes rel; a symlink in the repo is written at its target and kept, one leaving the repo is left alone. @param {string} rel @param {string} text */
  const put = (rel, text) => {
    try { if (dry) resolveInside(root, join(root, rel)); else safeWrite(root, rel, text) } catch (e) { kept.push({ path: rel, reason: why(e) }); return }
    edited.push(rel)
  }

  const settingsFile = join(root, SETTINGS)
  if (existsSync(settingsFile)) {
    let next = null
    try { next = withoutHooks(readFileSync(settingsFile, 'utf8')) } catch (e) { kept.push({ path: SETTINGS, reason: `${why(e)}; remove the agentlore hooks by hand` }) }
    if (next !== null) put(SETTINGS, next)
  }
  const wf = join(root, WORKFLOW)
  if (existsSync(wf)) {
    // Only the file init would write (any pinned version); an edited workflow is the user's now.
    if (isGeneratedWorkflow(readFileSync(wf, 'utf8'))) del(WORKFLOW)
    else kept.push({ path: WORKFLOW, reason: 'it differs from the one init writes; delete it yourself if you no longer need it' })
  }
  for (const rel of BLOCK_FILES) {
    const file = join(root, rel)
    if (!existsSync(file)) continue
    const next = withoutBlock(readFileSync(file, 'utf8'))
    if (next === null) continue
    if (next === '') del(rel)
    else put(rel, next)
  }
  for (const [dir, re] of [['.cursor/rules', /^agentlore(-.*)?\.mdc$/], ['.windsurf/rules', /^agentlore\.md$/]]) {
    let abs
    try { abs = resolveInside(root, join(root, /** @type {string} */ (dir))) } catch (e) { kept.push({ path: /** @type {string} */ (dir), reason: why(e) }); continue }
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

  ctx.emit({ dryRun: dry, removed, edited, kept, gitHook, purged: Boolean(flags.purge) })
  for (const k of kept) ctx.out(`agentlore ${dry ? 'would leave' : 'left'} ${k.path}: ${k.reason}`)
  if (!removed.length && !edited.length && gitHook !== 'removed') { if (!kept.length) ctx.out('agentlore: nothing to uninstall'); return 0 }
  const verb = dry ? 'would' : 'did'
  if (edited.length) ctx.out(`agentlore ${verb} edit ${edited.join(', ')}`)
  if (removed.length) ctx.out(`agentlore ${verb} remove ${removed.join(', ')}`)
  if (gitHook === 'removed') ctx.out('agentlore removed the git post-commit hook')
  if (!dry) ctx.out(flags.purge ? 'commit the changes to finish' : 'commit the changes to finish; your rules stay in .agentlore/ (use --purge to remove them)')
  return 0
}
