// Lint check "duplicate": two rules that say nearly the same thing (Jaccard similarity of word sets >= 0.8).
// The rule that prune would keep is decided by keepOrder; the other is reported (and deleted by prune --write).
import { similarity } from '../util.js'
import { isExpired } from './expired.js'

export const THRESHOLD = 0.8

/** @param {import('./schema.js').Doc} r */
const text = (r) => `${r.data.title ?? ''} ${r.body}`
/** @param {import('./schema.js').Doc} r */
const seen = (r) => (Number.isInteger(r.data.seen) ? r.data.seen : 1)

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
 * Greedy pass in keep order: a rule is a duplicate when it is similar to a rule already kept, so every
 * dropped rule has a near-identical survivor. Expired rules are left to the expired check.
 * @param {import('./schema.js').Doc[]} rules @param {string} [on] @param {number} [threshold]
 * @returns {Array<{ drop: import('./schema.js').Doc, keep: import('./schema.js').Doc, score: number }>}
 */
export function duplicates(rules, on, threshold = THRESHOLD) {
  const live = rules.filter((r) => !isExpired(r, on)).sort(keepOrder)
  /** @type {import('./schema.js').Doc[]} */
  const kept = []
  const out = []
  for (const r of live) {
    let best = null
    for (const k of kept) {
      const score = similarity(text(k), text(r))
      if (score >= threshold && (!best || score > best.score)) best = { keep: k, score }
    }
    if (best) out.push({ drop: r, keep: best.keep, score: best.score })
    else kept.push(r)
  }
  return out
}

/**
 * @param {import('./schema.js').Doc[]} rules @param {string} [on]
 * @returns {import('./schema.js').Finding[]}
 */
export function checkDuplicates(rules, on) {
  return duplicates(rules, on).map(({ drop, keep, score }) => ({
    id: 'duplicate',
    severity: 'warning',
    file: drop.rel,
    message: `near-duplicate of ${keep.rel} (similarity ${score.toFixed(2)}); merge them or delete this one`,
  }))
}
