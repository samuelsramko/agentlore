// Source "cursor-local": .cursor/rules/**/*.mdc files that git reports as untracked, ignored or modified, i.e. rules
// that exist only on this machine. Files agentlore generates (agentlore*.mdc) are skipped.
import { existsSync, readdirSync } from 'node:fs'
import { basename, join } from 'node:path'
import { cleanScope } from '../compile.js'
import { parse } from '../frontmatter.js'
import { run } from '../util.js'
import { extractItems, isDir, readSource, skippedNote, splitLearning, takeBudget } from './common.js'

export const id = 'cursor-local'

const RULES = '.cursor/rules'

/** @param {string} rel */
const wanted = (rel) => rel.startsWith(RULES + '/') && rel.endsWith('.mdc') && !basename(rel).startsWith('agentlore')

/**
 * Repo-relative .mdc paths under .cursor/rules that are untracked, ignored or changed (not deleted).
 * @param {string} root @returns {string[]}
 */
export function localRuleFiles(root) {
  if (!isDir(join(root, RULES))) return []
  const r = run('git', ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored', '--', RULES], { cwd: root, timeout: 10_000 })
  if (r.code !== 0) return []
  /** @type {Set<string>} */
  const out = new Set()
  const entries = r.stdout.split('\0')
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]
    if (e.length < 4) continue
    const xy = e.slice(0, 2)
    const rel = e.slice(3)
    if (xy[0] === 'R' || xy[0] === 'C') i++ // the next entry is the old path
    if (xy.includes('D')) continue
    if (rel.endsWith('/')) { // an ignored directory: list it ourselves
      for (const f of walk(join(root, rel), rel.replace(/\/$/, ''))) if (wanted(f)) out.add(f)
      continue
    }
    if (wanted(rel)) out.add(rel)
  }
  return [...out].sort()
}

/** @param {string} dir @param {string} rel @param {number} [depth] @returns {string[]} */
function walk(dir, rel, depth = 0) {
  if (depth > 4) return []
  /** @type {string[]} */
  const out = []
  let entries = []
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return [] }
  for (const e of entries) {
    if (e.isDirectory()) out.push(...walk(join(dir, e.name), `${rel}/${e.name}`, depth + 1))
    else if (e.isFile()) out.push(`${rel}/${e.name}`)
  }
  return out
}

/**
 * Cursor `globs` (comma-separated string or list) as a agentlore scope. Entries that are not plain globs (a newline or
 * a space in them) are dropped, see cleanScope. @param {any} data @returns {string[]}
 */
export function mdcScope(data) {
  if (data.alwaysApply === true) return ['**']
  const raw = Array.isArray(data.globs) ? data.globs : typeof data.globs === 'string' ? data.globs.split(',') : []
  return cleanScope(raw.map((g) => String(g).trim().replace(/^["']|["']$/g, '')).filter((g) => g && !g.includes('..')))
}

/**
 * Candidates from one .mdc rule file.
 * @param {string} text @param {string} rel @returns {import('./common.js').RawCandidate[]}
 */
export function mdcToCandidates(text, rel) {
  // Lone \r and U+2028/2029 become line breaks first, so no front matter value or body line spans two lines.
  const { data, body } = parse(String(text ?? '').replace(/\r\n?|[\u2028\u2029]/g, '\n'))
  const scope = mdcScope(data)
  const origin = { tool: 'cursor', source: 'local-rule', file: rel }
  // The title is the rule's first sentence. `description` only tells Cursor when to attach the rule ("payments",
  // "API rules"); it is a label, not an instruction an agent can follow.
  return extractItems(body).map((t) => ({ ...splitLearning(t), scope, origin })).filter((c) => c.title)
}

/**
 * @param {string} root @param {any} config @param {import('./common.js').HashState} state @param {import('./common.js').CollectOpts} [opts]
 * @returns {Promise<import('./common.js').SourceResult>}
 */
export async function collect(root, config, state, opts = {}) {
  /** @type {import('./common.js').RawCandidate[]} */
  const candidates = []
  /** @type {Record<string,string>} */
  const hashes = {}
  let files = 0
  let unchanged = 0
  let skipped = 0
  if (!existsSync(join(root, RULES))) return { candidates, hashes, files, unchanged }
  for (const rel of localRuleFiles(root)) {
    const file = join(root, rel)
    const src = readSource(file, state, opts)
    if (!src) continue
    if (src.tooLarge) { skipped++; continue }
    files++
    if (!src.changed) { hashes[file] = src.hash; unchanged++; continue }
    if (!takeBudget(state, src.text)) { skipped++; continue }
    hashes[file] = src.hash
    candidates.push(...mdcToCandidates(src.text, rel))
  }
  return { candidates, hashes, files, unchanged, ...skippedNote(skipped) }
}
