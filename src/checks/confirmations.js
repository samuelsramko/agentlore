// Lint checks on .agentlore/confirmations/ (see SPEC.md "Confirmation"). A confirmation is not rendered into any
// agent's instructions, but it sits in the repository next to the rules, so it may hold nothing but an author and a
// date: anything else is an error, and the secrets and injection checks run on it like on a rule.
import { parse } from '../frontmatter.js'
import { confirmationKey } from '../model.js'
import { stripHidden } from '../unicode.js'
import { scanInjection } from './injection.js'
import { isIsoDate } from './schema.js'
import { secretLines } from './secrets.js'

/** @param {string} rel */
const posix = (rel) => rel.replace(/\\/g, '/')
/** Short, single-line echo of a value, hidden characters removed. @param {unknown} v */
const clip = (v) => { const s = stripHidden(String(v)).replace(/\s+/g, ' '); return s.length > 40 ? s.slice(0, 39) + '…' : s }

/**
 * What is wrong with a confirmation file's text ('' when nothing): it must be front matter with an `author` (and
 * optionally a `date`) and nothing else.
 * @param {string} text
 */
export function confirmationProblem(text) {
  const { data, body, hasFrontMatter } = parse(text)
  if (!hasFrontMatter) return 'no front matter'
  const extra = Object.keys(data).filter((k) => k !== 'author' && k !== 'date')
  if (extra.length) return `unexpected field "${clip(extra[0])}"`
  if (typeof data.author !== 'string' || !data.author.trim()) return 'missing "author"'
  if (data.author.length > 200) return '"author" is longer than 200 characters'
  if (data.date !== undefined && !isIsoDate(data.date)) return `"date" must be a date like 2026-12-04, not "${clip(data.date)}"`
  if (body.trim()) return 'text after the front matter'
  return ''
}

/**
 * - schema (error): a confirmation file that holds anything but `author` and `date`;
 * - secrets, injection (error): what the scrubber or the injection patterns find in a confirmation file;
 * - schema (warning): a confirmation folder whose rule or decision does not exist (renamed or deleted after the
 *   confirmation was added, so its authors no longer count), and an entry under confirmations/ that is not
 *   `<rules|decisions>/<id>/<author>.md`, which nothing reads.
 * @param {import('../model.js').Confirmations} conf @param {import('./schema.js').Doc[]} rules @param {import('./schema.js').Doc[]} decisions
 * @returns {import('./schema.js').Finding[]}
 */
export function checkConfirmations(conf, rules, decisions) {
  /** @type {import('./schema.js').Finding[]} */
  const out = []
  /** @param {string} id @param {'error'|'warning'} severity @param {string} rel @param {string} message */
  const add = (id, severity, rel, message) => out.push({ id, severity, file: posix(rel), message })
  for (const c of [...conf.rules.values(), ...conf.decisions.values()].flat()) {
    const problem = confirmationProblem(c.text)
    if (problem) add('schema', 'error', c.rel, `${problem}: a confirmation holds only "author" and "date" front matter, nothing else`)
    const secrets = secretLines(c.text)
    if (secrets.length) add('secrets', 'error', c.rel, `contains a secret-like value at line ${secrets[0]}`)
    const hit = scanInjection(c.text)[0]
    if (hit) add('injection', 'error', c.rel, `${hit.label} at line ${hit.line}`)
  }
  const keys = {
    rule: new Set(rules.map((r) => confirmationKey(r, 'rule'))),
    decision: new Set(decisions.map((d) => confirmationKey(d, 'decision'))),
  }
  for (const f of conf.folders) {
    if (keys[f.kind].has(f.id)) continue
    add('schema', 'warning', f.rel, `confirms ${f.kind} "${clip(f.id)}", which does not exist; rename the folder to the ${f.kind}'s ${f.kind === 'rule' ? 'id' : 'number'} or delete it`)
  }
  for (const rel of conf.stray) {
    add('schema', 'warning', rel, 'not a confirmation (.agentlore/confirmations/<rules|decisions>/<id>/<author>.md), so agentlore ignores it; move or delete it')
  }
  return out
}
