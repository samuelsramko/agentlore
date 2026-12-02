// Lint check "stale-ref": a rule or decision names a file it depends on (`refs`), and that file is gone,
// or the `file#symbol` it points at no longer contains the symbol (plain-text search).
import { existsSync, readFileSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { asList } from '../model.js'

const MAX_READ = 4 * 1024 * 1024

/**
 * @typedef {{ doc: import('./schema.js').Doc, ref: string, reason: string }} StaleRef
 */

/**
 * @param {string} root @param {import('./schema.js').Doc[]} docs
 * @returns {StaleRef[]}
 */
export function staleRefs(root, docs) {
  /** @type {StaleRef[]} */
  const out = []
  for (const doc of docs) {
    for (const ref of asList(doc.data.refs)) {
      const reason = refProblem(root, ref)
      if (reason) out.push({ doc, ref, reason })
    }
  }
  return out
}

/** Why a ref is stale, or '' when it is fine. @param {string} root @param {string} ref */
export function refProblem(root, ref) {
  const r = String(ref).trim()
  if (!r || /^[a-z][a-z0-9+.-]*:\/\//i.test(r)) return '' // URLs are not checked
  const hash = r.indexOf('#')
  const path = hash === -1 ? r : r.slice(0, hash)
  const symbol = hash === -1 ? '' : r.slice(hash + 1).trim()
  if (!path) return 'names no file'
  const abs = resolve(root, path)
  const rel = relative(root, abs)
  if (isAbsolute(path) || rel.startsWith('..') || isAbsolute(rel)) return 'points outside the repository'
  const glob = path.search(/[*?[{]/)
  if (glob !== -1) {
    const prefix = path.slice(0, glob).replace(/[^/]*$/, '')
    return !prefix || existsSync(join(root, prefix)) ? '' : `${prefix} does not exist`
  }
  if (!existsSync(abs)) return 'does not exist'
  if (!symbol) return ''
  let st
  try { st = statSync(abs) } catch { return 'cannot be read' }
  if (st.isDirectory()) return `is a directory, so #${symbol} cannot be searched`
  if (st.size > MAX_READ) return ''
  let text = ''
  try { text = readFileSync(abs, 'utf8') } catch { return 'cannot be read' }
  return text.includes(symbol) ? '' : `"${symbol}" not found in ${path}`
}

/**
 * @param {string} root @param {import('./schema.js').Doc[]} docs
 * @returns {import('./schema.js').Finding[]}
 */
export function checkStale(root, docs) {
  return staleRefs(root, docs).map(({ doc, ref, reason }) => ({
    id: 'stale-ref',
    severity: 'warning',
    file: doc.rel,
    message: `refs "${ref}": ${reason}; update the rule or its refs`,
  }))
}
