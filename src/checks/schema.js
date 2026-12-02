// Lint check "schema": required fields, valid status values and ISO dates, ids that match the file name,
// unique ids, rule body length. See SPEC.md "Rule", "Decision" and "Lint".
import { basename } from 'node:path'

/**
 * @typedef {{ id: string, severity: 'error'|'warning', file: string, message: string }} Finding
 * @typedef {import('../model.js').Item & { kind: 'rule'|'decision', text: string, hasFrontMatter: boolean }} Doc
 */

export const RULE_STATUS = ['approved', 'proposed']
export const DECISION_STATUS = ['proposed', 'accepted', 'superseded']
export const MAX_BODY = 1200
export const MAX_ID = 60

const RULE_DATES = ['created', 'updated', 'expires']
const DECISION_DATES = ['date']

/** True for a real calendar date written as YYYY-MM-DD. @param {unknown} v */
export function isIsoDate(v) {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false
  const d = new Date(`${v}T00:00:00Z`)
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v
}

/** @param {unknown} v */
const missing = (v) => v === undefined || v === null || String(v).trim() === ''

/**
 * @param {Doc[]} rules @param {Doc[]} decisions
 * @returns {Finding[]}
 */
export function checkSchema(rules, decisions) {
  /** @type {Finding[]} */
  const out = []
  /** @param {Doc} doc @param {string} message */
  const add = (doc, message) => out.push({ id: 'schema', severity: 'error', file: doc.rel, message })

  for (const r of rules) {
    if (!r.hasFrontMatter) { add(r, 'no front matter: start the file with a --- block holding id and title'); continue }
    const d = r.data
    if (missing(d.id)) add(r, 'missing required field "id"')
    if (missing(d.title)) add(r, 'missing required field "title"')
    if (!missing(d.id)) {
      const id = String(d.id)
      if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id) || id.length > MAX_ID) add(r, `id "${clip(id)}" must be a kebab-case slug of at most ${MAX_ID} characters`)
      if (id !== basename(r.rel, '.md')) add(r, `id "${clip(id)}" does not match the file name; rename the file to ${clip(id)}.md`)
    }
    if (d.status !== undefined && !RULE_STATUS.includes(String(d.status))) add(r, `status "${clip(d.status)}" is not one of ${RULE_STATUS.join(', ')}`)
    checkDates(r, RULE_DATES, add)
    if (d.seen !== undefined && d.seen !== null && !(Number.isInteger(d.seen) && d.seen >= 1)) add(r, '"seen" must be a whole number of at least 1')
    if (r.body.length > MAX_BODY) add(r, `body is ${r.body.length} characters; the limit is ${MAX_BODY.toLocaleString('en-US')} (1 to 5 sentences)`)
  }

  for (const dec of decisions) {
    if (!dec.hasFrontMatter) { add(dec, 'no front matter: start the file with a --- block holding id, title and status'); continue }
    const d = dec.data
    if (missing(d.id)) add(dec, 'missing required field "id"')
    if (missing(d.title)) add(dec, 'missing required field "title"')
    if (missing(d.status)) add(dec, 'missing required field "status"')
    else if (!DECISION_STATUS.includes(String(d.status))) add(dec, `status "${clip(d.status)}" is not one of ${DECISION_STATUS.join(', ')}`)
    if (!missing(d.id)) {
      const id = String(d.id)
      if (!/^\d{4}$/.test(id)) add(dec, `id "${clip(id)}" must be four digits in quotes, like "0003"`)
      const name = basename(dec.rel, '.md')
      if (name !== id && !name.startsWith(`${id}-`)) add(dec, `id "${clip(id)}" does not match the file name; name the file ${clip(id)}-<slug>.md`)
    }
    checkDates(dec, DECISION_DATES, add)
  }

  for (const [kind, docs] of /** @type {const} */ ([['rule', rules], ['decision', decisions]])) {
    /** @type {Map<string, Doc[]>} */
    const byId = new Map()
    for (const doc of docs) {
      if (missing(doc.data.id)) continue
      const id = String(doc.data.id)
      byId.set(id, [...(byId.get(id) || []), doc])
    }
    for (const [id, group] of byId) {
      if (group.length < 2) continue
      for (const doc of group) {
        const others = group.filter((g) => g !== doc).map((g) => g.rel).join(', ')
        add(doc, `${kind} id "${clip(id)}" is also used by ${others}`)
      }
    }
  }
  return out
}

/** @param {Doc} doc @param {string[]} keys @param {(doc: Doc, message: string) => void} add */
function checkDates(doc, keys, add) {
  for (const k of keys) {
    const v = doc.data[k]
    if (v === undefined || v === null) continue
    if (!isIsoDate(v)) add(doc, `"${k}" must be a date like 2027-06-02, not "${clip(v)}"`)
  }
}

/** Short, single-line echo of a front matter value. @param {unknown} v */
const clip = (v) => { const s = String(v).replace(/\s+/g, ' '); return s.length > 40 ? s.slice(0, 39) + '…' : s }
