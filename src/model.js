import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { basename, join, relative, sep } from 'node:path'
import { parse, stringify } from './frontmatter.js'
import { decisionsDir, rulesDir } from './paths.js'
import { slugify, today, writeFileAtomic } from './util.js'

/**
 * @typedef {{ id: string, file: string, rel: string, data: Record<string, any>, body: string }} Item
 * @typedef {{ rel: string, reason: string }} Skipped
 */

export const SYMLINK_NOT_ALLOWED = 'symlink not allowed'

/** @param {string} path @returns {import('node:fs').Stats | null} */
const lstat = (path) => { try { return lstatSync(path) } catch { return null } }

/**
 * The first component of `dir` below `root` that is a symlink ('' when none; `root` itself is not checked).
 * @param {string} root @param {string} dir
 */
function linkOnPath(root, dir) {
  let cur = root
  for (const part of relative(root, dir).split(sep).filter(Boolean)) {
    cur = join(cur, part)
    if (lstat(cur)?.isSymbolicLink()) return cur
  }
  return ''
}

/**
 * The rule or decision files of `dir`, plus what was skipped: a symlinked .agentlore/ or rules/decisions directory
 * (nothing in it is read), and entries that are symlinks or not regular files. Symlinks are never followed, so a
 * committed link to a file outside the repo can never reach a compiled block or a pull request.
 * @param {string} dir @param {string} root @returns {{ files: string[], skipped: Skipped[] }}
 */
function scanDir(dir, root) {
  const link = linkOnPath(root, dir)
  if (link) return { files: [], skipped: [{ rel: relative(root, link), reason: SYMLINK_NOT_ALLOWED }] }
  if (!lstat(dir)?.isDirectory()) return { files: [], skipped: [] }
  /** @type {string[]} */
  const files = []
  /** @type {Skipped[]} */
  const skipped = []
  for (const f of readdirSync(dir).sort()) {
    if (!f.endsWith('.md') || f.startsWith('.') || f.toLowerCase() === 'readme.md') continue
    const file = join(dir, f)
    const st = lstat(file)
    if (st?.isFile()) files.push(file)
    else skipped.push({ rel: relative(root, file), reason: st?.isSymbolicLink() ? SYMLINK_NOT_ALLOWED : 'not a regular file' })
  }
  return { files, skipped }
}

/** @param {string} dir @param {string} root @returns {Item[]} */
function loadDir(dir, root) {
  return scanDir(dir, root).files.map((file) => {
    const { data, body } = parse(readFileSync(file, 'utf8'))
    const id = String(data.id ?? basename(file, '.md'))
    return { id, file, rel: relative(root, file), data, body: body.trim() }
  })
}

/**
 * What loadRules and loadDecisions skip, for lint to report (e.g. as "symlink not allowed").
 * @param {string} root @returns {Skipped[]}
 */
export const listSkipped = (root) => [...scanDir(rulesDir(root), root).skipped, ...scanDir(decisionsDir(root), root).skipped]
  .filter((s, i, all) => all.findIndex((o) => o.rel === s.rel) === i)

/** @param {string} root */
export const loadRules = (root) => loadDir(rulesDir(root), root)
/** @param {string} root */
export const loadDecisions = (root) => loadDir(decisionsDir(root), root)

/** @param {any} v @returns {string[]} */
export const asList = (v) => (Array.isArray(v) ? v.map(String) : v == null || v === '' ? [] : [String(v)])

/** Global rules have scope ["**"] (or none). @param {Item} r */
export const isGlobal = (r) => { const s = asList(r.data.scope); return s.length === 0 || (s.length === 1 && s[0] === '**') }

/** @param {Item} r @param {string} [on] */
export function isActiveRule(r, on = today()) {
  if (String(r.data.status ?? 'approved') === 'proposed') return false
  const exp = r.data.expires ? String(r.data.expires) : ''
  return !exp || exp >= on
}

/** @param {Item} d */
export const isActiveDecision = (d) => String(d.data.status ?? '') === 'accepted'

/** First sentence of the "## Decision" section, or of the body. @param {Item} d */
export function decisionSummary(d) {
  const m = d.body.match(/##\s*Decision\s*\n+([\s\S]*?)(\n##\s|$)/i)
  const text = (m ? m[1] : d.body).replace(/\s+/g, ' ').trim()
  const s = text.match(/^(.+?[.!?])(\s|$)/)
  return (s ? s[1] : text).slice(0, 300)
}

/** Next 4-digit decision number. @param {string} root */
export function nextDecisionNumber(root) {
  const nums = loadDecisions(root).map((d) => parseInt(String(d.data.id ?? d.id), 10)).filter((n) => !Number.isNaN(n))
  return String((nums.length ? Math.max(...nums) : 0) + 1).padStart(4, '0')
}

/** Unique rule id from a title. @param {string} root @param {string} title */
export function newRuleId(root, title) {
  const base = slugify(title)
  const taken = new Set(loadRules(root).map((r) => r.id))
  let id = base
  for (let i = 2; taken.has(id); i++) id = `${base}-${i}`
  return id
}

/** @param {string} root @param {Record<string, any>} data @param {string} body @returns {string} the file path */
export function writeRule(root, data, body) {
  const file = join(rulesDir(root), `${data.id}.md`)
  writeFileAtomic(file, stringify(data, body), undefined, root)
  return file
}

/** @param {string} root @param {Record<string, any>} data @param {string} body */
export function writeDecision(root, data, body) {
  const file = join(decisionsDir(root), `${data.id}-${slugify(String(data.title))}.md`)
  writeFileAtomic(file, stringify(data, body), undefined, root)
  return file
}
