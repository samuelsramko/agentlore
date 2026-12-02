// Lint check "expired": rules whose `expires` date has passed. They no longer compile, so the file is dead weight.
import { today } from '../util.js'

/** @param {import('./schema.js').Doc} r @param {string} [on] YYYY-MM-DD */
export function isExpired(r, on = today()) {
  const e = r.data.expires
  return e !== undefined && e !== null && String(e) !== '' && String(e) < on
}

/**
 * @param {import('./schema.js').Doc[]} rules @param {string} [on]
 * @returns {import('./schema.js').Finding[]}
 */
export function checkExpired(rules, on = today()) {
  return rules.filter((r) => isExpired(r, on)).map((r) => ({
    id: 'expired',
    severity: 'warning',
    file: r.rel,
    message: `expired on ${String(r.data.expires)} and no longer compiles; renew "expires" or delete the rule`,
  }))
}
