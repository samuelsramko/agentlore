// Lint check "duplicate": two rules that say nearly the same thing (Jaccard similarity of word sets >= 0.8), or that
// have near-identical titles and the same scope, however their bodies are worded (the match capture and promote use,
// see util.sameLearning). The rule that prune would keep is decided by keepOrder; the other is reported (and deleted
// by prune --write).
import { asList, seenOf } from '../model.js'
import { SIMILAR, closeTitleKeys, similarity, titleKey } from '../util.js'
import { isExpired } from './expired.js'

export const THRESHOLD = SIMILAR

/** @param {import('./schema.js').Doc} r */
const text = (r) => `${r.data.title ?? ''} ${r.body}`
/** How many developers' agents learned the rule, its confirmations included. @param {import('./schema.js').Doc} r */
const seen = (r) => seenOf(r)
/** The scope as one comparable string ('**' for a global rule). @param {import('./schema.js').Doc} r */
const scopeKey = (r) => {
  const s = [...new Set(asList(r.data.scope))].sort()
  return !s.length || (s.length === 1 && s[0] === '**') ? '**' : s.join(',')
}

/**
 * Which of two duplicates to keep: approved before proposed, then the higher `seen`, then the older `created`,
 * then the id. Negative means a is kept.
 * @param {import('./schema.js').Doc} a @param {import('./schema.js').Doc} b
 */
export function keepOrder(a, b) {
  const pa = String(a.data.status ?? 'approved') === 'proposed' ? 1 : 0
  const pb = String(b.data.status ?? 'approved') === 'proposed' ? 1 : 0
  if (pa !== pb) return pa - pb
  if (seen(a) !== seen(b)) return seen(b) - seen(a)
  const ca = String(a.data.created ?? '9999')
  const cb = String(b.data.created ?? '9999')
  if (ca !== cb) return ca < cb ? -1 : 1
  return a.id.localeCompare(b.id)
}

/**
 * Greedy pass in keep order: a rule is a duplicate when it is similar to a rule already kept, or has a near-identical
 * title and the same scope (`reason: 'title'`; a rule scoped to one folder is not a duplicate of the same rule for
 * another), so every dropped rule has a near-identical survivor. Expired rules are left to the expired check.
 * @param {import('./schema.js').Doc[]} rules @param {string} [on] @param {number} [threshold]
 * @returns {Array<{ drop: import('./schema.js').Doc, keep: import('./schema.js').Doc, score: number, reason: 'text'|'title' }>}
 */
export function duplicates(rules, on, threshold = THRESHOLD) {
  const live = rules.filter((r) => !isExpired(r, on)).sort(keepOrder)
    .map((r) => ({ r, title: titleKey(String(r.data.title ?? '')), scope: scopeKey(r) }))
  /** @type {typeof live} */
  const kept = []
  const out = []
  for (const x of live) {
    /** @type {{ keep: import('./schema.js').Doc, score: number, reason: 'text'|'title' } | null} */
    let best = null
    for (const k of kept) {
      const score = similarity(text(k.r), text(x.r))
      const reason = score >= threshold ? 'text' : k.scope === x.scope && closeTitleKeys(k.title, x.title) ? 'title' : ''
      if (reason && (!best || score > best.score)) best = { keep: k.r, score, reason }
    }
    if (best) out.push({ drop: x.r, ...best })
    else kept.push(x)
  }
  return out
}

/**
 * @param {import('./schema.js').Doc[]} rules @param {string} [on]
 * @returns {import('./schema.js').Finding[]}
 */
export function checkDuplicates(rules, on) {
  return duplicates(rules, on).map(({ drop, keep, score, reason }) => ({
    id: 'duplicate',
    severity: 'warning',
    file: drop.rel,
    message: `near-duplicate of ${keep.rel} (${reason === 'title' ? 'near-identical title, ' : ''}similarity ${score.toFixed(2)}); merge them or delete this one`,
  }))
}
