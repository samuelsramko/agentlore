// Lint check "schema": required fields, valid status values and ISO dates, ids that match the file name,
// unique ids, rule body length, scopes that are plain globs, no block markers. See SPEC.md "Rule", "Decision" and
// "Lint".
import { basename } from 'node:path'
import { MARKER, MAX_GLOB, decisionPath, isSafeGlob } from '../compile.js'
import { asList } from '../model.js'
import { stripHidden } from '../unicode.js'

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
  /** @param {Doc} doc @param {string} message */
  const warn = (doc, message) => out.push({ id: 'schema', severity: 'warning', file: doc.rel, message })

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
    checkScope(r, add)
    checkMarkers(r, add)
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
      else if (/^\d{4}$/.test(id) && d.status === 'accepted' && !missing(d.title) && dec.rel.replace(/\\/g, '/') !== decisionPath(dec)) {
        // The compiled block prints a path built from the number and title, never the file name itself.
        warn(dec, `file name should be ${basename(decisionPath(dec))}: the compiled block points agents there`)
      }
    }
    checkDates(dec, DECISION_DATES, add)
    checkScope(dec, add)
    checkMarkers(dec, add)
  }

  // Two pull requests open at once can each add the next decision number, and both merge cleanly. That is not the
  // pull request's fault: after the merge, `compile --pr` (the workflow's compile job) gives the decision that reached
  // the base branch later the next free number. So a shared four-digit decision number is a warning; any other shared
  // id is an error.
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
      const renumbered = kind === 'decision' && /^\d{4}$/.test(id)
      for (const doc of group) {
        const others = group.filter((g) => g !== doc).map((g) => g.rel).join(', ')
        if (renumbered) {
          warn(doc, `decision id "${id}" is also used by ${others}; after the merge, the workflow's compile job ` +
            '(agentlore compile --pr) gives the one that reached the base branch later the next free number; ' +
            'without that job, rename that one to the next free number and set its id')
        } else {
          add(doc, `${kind} id "${clip(id)}" is also used by ${others}; give one of them another id and rename its file to match`)
        }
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

/** Every scope entry must be a plain glob; compile drops the others. @param {Doc} doc @param {(doc: Doc, message: string) => void} add */
function checkScope(doc, add) {
  const v = doc.data.scope
  if (v === undefined || v === null) return
  if (typeof v === 'object' && !Array.isArray(v)) { add(doc, '"scope" must be a list of globs'); return }
  for (const g of asList(v)) {
    if (isSafeGlob(g)) continue
    add(doc, g.length > MAX_GLOB
      ? `scope entry of ${g.length} characters is too long (at most ${MAX_GLOB})`
      : `scope entry "${clip(g)}" is not a plain glob: use letters, digits and _ . / * ? { } [ ] , ! @ + - only, no spaces`)
  }
}

/** The block markers have no place in a rule or decision: they would cut the generated block short. @param {Doc} doc @param {(doc: Doc, message: string) => void} add */
function checkMarkers(doc, add) {
  const values = [doc.text, doc.body, ...Object.values(doc.data).flatMap((v) => asList(v))]
  if (values.some((v) => MARKER.test(String(v ?? '')))) add(doc, 'contains an agentlore block marker ("<!-- agentlore:begin/end -->"); remove it')
}

/** Short, single-line echo of a front matter value, hidden characters removed. @param {unknown} v */
const clip = (v) => { const s = stripHidden(String(v)).replace(/\s+/g, ' '); return s.length > 40 ? s.slice(0, 39) + '…' : s }
