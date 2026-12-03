// Source "codex": Codex CLI memories under $CODEX_HOME/memories/ (or memories_v2/), plus $CODEX_HOME/AGENTS.md
// when capture.includeUserLevel is true and this developer opted in locally (privacyOptIn).
//
// Codex memories are global (one store for every project). Its consolidated MEMORY.md is a list of blocks:
//   # Task Group: <name>
//   scope: ...
//   applies_to: cwd=<path>; reuse_rule=...
//   ## Task 1: ...            (### rollout_summary_files, ### keywords: session bookkeeping, skipped)
//   ## User preferences       - when <situation>, the user asked / corrected: "<quote>" -> <future default> [Task 1]
//   ## Reusable knowledge     - validated facts, procedures
//   ## Failures and how to do differently
// Only blocks whose cwd is this repository (or a folder inside it) are read, so one project's memories never land
// in another project's inbox. raw_memories.md, memory_summary.md, rollout_summaries/ and skills/ are not read:
// they are inputs to or digests of MEMORY.md, or contain the user profile.
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { privacyOptIn } from '../config.js'
import { codexDir, home } from '../paths.js'
import { MAX_SOURCE_BYTES, displayPath, isDir, oneLine, readSource, repoRoots, skippedNote, splitLearning, takeBudget } from './common.js'
import { itemsToCandidates } from './claude-local.js'

export const id = 'codex'

const SKIP_DIRS = new Set(['.git', 'rollout_summaries', 'skills'])
// The consolidated MEMORY.md holds every project's memories, so it may be larger than a single local file.
const MAX_MEMORY_BYTES = 4 * MAX_SOURCE_BYTES

/** MEMORY.md files under a memories root (depth <= 3). @param {string} dir @param {number} [depth] @returns {string[]} */
function memoryFiles(dir, depth = 0) {
  if (depth > 3 || !isDir(dir)) return []
  /** @type {string[]} */
  const out = []
  let entries = []
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return [] }
  for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (e.isDirectory() && !SKIP_DIRS.has(e.name)) out.push(...memoryFiles(join(dir, e.name), depth + 1))
    else if (e.isFile() && e.name === 'MEMORY.md') out.push(join(dir, e.name))
  }
  return out
}

/** @param {string} text @returns {string[]} */
function cwdsIn(text) {
  return [...text.matchAll(/\bcwd=\s*["'`]?(.+?)["'`]?\s*(?=[;,)]|\s+\w+=|$)/gm)].map((m) => m[1].trim()).filter(Boolean)
}

/**
 * Where a Codex cwd sits in this repo: '' for the root, 'sub/dir' for a folder inside it, null when outside.
 * @param {string} cwd @param {string[]} roots @returns {string|null}
 */
export function cwdInRepo(cwd, roots) {
  let p = cwd.replace(/^~(?=\/|$)/, home()).replace(/\/+$/, '')
  for (const r of roots) {
    if (p === r) return ''
    if (p.startsWith(r + '/')) return p.slice(r.length + 1)
  }
  return null
}

/** @param {string} kind @param {string} text */
function bulletText(kind, text) {
  let t = oneLine(text).replace(/\s*\[Task[^\][]*\]/gi, '').trim() // no `[` inside: an unclosed "[Task" scans to the next one only
  if (/^related skill\b/i.test(t)) return ''
  if (kind === 'prefs') {
    const arrow = t.split(/\s*(?:->|→|=>)\s*/)
    if (arrow.length > 1) t = arrow.slice(1).join(' ')
    else t = t.replace(/^when\s+[^,]+,\s*the user\s+(?:asked|corrected|said|requested)[^:]*:\s*/i, '')
    t = t.replace(/^["“](.*)["”]$/, '$1')
  }
  return t.trim()
}

/**
 * Learnings from a Codex MEMORY.md that apply to this repository.
 * @param {string} text @param {string[]} roots @returns {Array<{ text: string, scope: string[] }>}
 */
export function parseCodexMemory(text, roots) {
  /** @type {Array<{ text: string, scope: string[] }>} */
  const out = []
  const blocks = String(text ?? '').replace(/\r\n/g, '\n').split(/^(?=# )/m).filter((b) => b.startsWith('# '))
  for (const block of blocks) {
    const header = block.split(/^## /m)[0]
    const applies = header.match(/^applies_to:.*$/m)
    const cwds = cwdsIn(applies ? applies[0] : block)
    if (!cwds.length) continue
    const places = cwds.map((c) => cwdInRepo(c, roots))
    if (places.some((p) => p === null)) continue
    const sub = /** @type {string} */ (places[0])
    const scope = sub && places.every((p) => p === sub) ? [`${sub}/**`] : ['**']
    /** @type {string|null} */
    let kind = null
    /** @type {string|null} */
    let cur = null
    const flush = () => { if (cur !== null && kind) { const t = bulletText(kind, cur); if (t) out.push({ text: t, scope }) } cur = null }
    for (const line of block.split('\n')) {
      const h2 = line.match(/^##\s+([\s\S]*)/)
      if (h2) {
        flush()
        const h = h2[1].trim().toLowerCase()
        kind = h.startsWith('user preferences') ? 'prefs'
          : h.startsWith('reusable knowledge') ? 'knowledge'
          : h.startsWith('failures') ? 'failures' : null
        continue
      }
      if (!kind) continue
      if (/^#/.test(line) || !line.trim()) { flush(); continue }
      const b = line.match(/^(\s*)[-*+]\s+([\s\S]*)/)
      if (b && b[1].length < 2) { flush(); cur = b[2]; continue }
      if (cur !== null) cur += (b ? '; ' : ' ') + (b ? b[2] : line.trim())
    }
    flush()
  }
  return out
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
  const base = codexDir()
  if (!isDir(base)) return { candidates, hashes, files, unchanged, skipped: 'no Codex home' }
  const roots = repoRoots(root)
  for (const file of [...memoryFiles(join(base, 'memories')), ...memoryFiles(join(base, 'memories_v2'))]) {
    const src = readSource(file, state, { ...opts, maxBytes: MAX_MEMORY_BYTES })
    if (!src) continue
    if (src.tooLarge) { skipped++; continue }
    files++
    if (!src.changed) { hashes[file] = src.hash; unchanged++; continue }
    if (!takeBudget(state, src.text)) { skipped++; continue }
    hashes[file] = src.hash
    for (const { text, scope } of parseCodexMemory(src.text, roots)) {
      const l = splitLearning(text)
      if (l.title) candidates.push({ ...l, scope, origin: { tool: 'codex', source: 'memory', file: displayPath(file) } })
    }
  }
  // Team config AND this developer's local opt-in ($AGENTLORE_HOME/config.json or AGENTLORE_INCLUDE_USER_LEVEL=1).
  if (privacyOptIn(config, 'includeUserLevel')) {
    const file = join(base, 'AGENTS.md')
    const src = readSource(file, state, opts)
    if (src?.tooLarge) skipped++
    else if (src) {
      files++
      if (!src.changed) { hashes[file] = src.hash; unchanged++ }
      else if (!takeBudget(state, src.text)) skipped++
      else {
        hashes[file] = src.hash
        candidates.push(...itemsToCandidates(src.text, { tool: 'codex', source: 'user', file: displayPath(file) }))
      }
    }
  }
  return { candidates, hashes, files, unchanged, ...skippedNote(skipped) }
}
