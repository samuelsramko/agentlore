// Loads .agentlore/ for the checks and runs all of them. Used by lint, drift and prune.
import { renderBlock } from '../compile.js'
import { parse } from '../frontmatter.js'
import { attachConfirmations, loadDecisions, loadRules, readCapped } from '../model.js'
import { today } from '../util.js'
import { checkBudget } from './budget.js'
import { checkConfirmations } from './confirmations.js'
import { checkConflicts } from './conflict.js'
import { checkDuplicates } from './duplicate.js'
import { checkExpired, isExpired } from './expired.js'
import { checkFiles } from './files.js'
import { checkInjection } from './injection.js'
import { checkSchema } from './schema.js'
import { checkPlaceholders, checkSecrets } from './secrets.js'
import { checkStale } from './stale.js'

/** Check ids in report order. */
export const CHECKS = ['file', 'schema', 'size-budget', 'secrets', 'injection', 'redacted', 'conflict', 'duplicate', 'expired', 'stale-ref']

/**
 * Every rule and decision file, whatever its status (proposed ones are linted too), with its raw text and the authors
 * of its confirmation files (`confirmed`), plus the confirmations themselves.
 * @param {string} root
 * @returns {{ rules: import('./schema.js').Doc[], decisions: import('./schema.js').Doc[], confirmations: import('../model.js').Confirmations }}
 */
export function loadDocs(root) {
  /** @param {import('../model.js').Item} item @param {'rule'|'decision'} kind @returns {import('./schema.js').Doc} */
  const doc = (item, kind) => {
    const text = readCapped(item.file) ?? ''
    return { ...item, kind, text, hasFrontMatter: parse(text).hasFrontMatter }
  }
  const rules = loadRules(root).map((r) => doc(r, 'rule'))
  const decisions = loadDecisions(root).map((d) => doc(d, 'decision'))
  const confirmations = attachConfirmations(root, rules, decisions)
  return { rules, decisions, confirmations }
}

/**
 * @param {string} root @param {any} config @param {{ on?: string }} [opts]
 * @returns {{ findings: import('./schema.js').Finding[], rules: import('./schema.js').Doc[], decisions: import('./schema.js').Doc[], lines: number }}
 */
export function runChecks(root, config, opts = {}) {
  const on = opts.on || today()
  const { rules, decisions, confirmations } = loadDocs(root)
  const all = [...rules, ...decisions]
  const { lines } = renderBlock(root, config)
  const findings = sortFindings([
    ...checkFiles(root),
    ...checkSchema(rules, decisions),
    ...checkConfirmations(confirmations, rules, decisions),
    ...checkBudget({ lines, maxLines: config?.budget?.maxLines ?? 200 }),
    ...checkSecrets(all),
    ...checkInjection(all),
    ...checkPlaceholders(all),
    ...checkConflicts(rules, on),
    ...checkDuplicates(rules, on),
    ...checkExpired(rules, on),
    ...checkStale(root, liveDocs(rules, decisions, on)),
  ])
  return { findings, rules, decisions, lines }
}

/**
 * Rules that have not expired and decisions that are not superseded: the ones whose refs still matter.
 * @param {import('./schema.js').Doc[]} rules @param {import('./schema.js').Doc[]} decisions @param {string} [on]
 */
export const liveDocs = (rules, decisions, on = today()) => [
  ...rules.filter((r) => !isExpired(r, on)),
  ...decisions.filter((d) => String(d.data.status ?? '') !== 'superseded'),
]

/** Errors first, then by check, then by file. @param {import('./schema.js').Finding[]} findings */
export function sortFindings(findings) {
  const rank = (/** @type {string} */ id) => { const i = CHECKS.indexOf(id); return i === -1 ? CHECKS.length : i }
  return [...findings].sort((a, b) =>
    (a.severity === b.severity ? 0 : a.severity === 'error' ? -1 : 1) ||
    rank(a.id) - rank(b.id) ||
    a.file.localeCompare(b.file))
}

/**
 * One line per finding with aligned columns: "error  injection  .agentlore/rules/x.md  message".
 * @param {import('./schema.js').Finding[]} findings
 * @returns {string[]}
 */
export function formatFindings(findings) {
  const sw = Math.max(0, ...findings.map((f) => f.severity.length))
  const iw = Math.max(0, ...findings.map((f) => f.id.length))
  const fw = Math.min(48, Math.max(0, ...findings.map((f) => f.file.length)))
  return findings.map((f) => `${f.severity.padEnd(sw)}  ${f.id.padEnd(iw)}  ${f.file.padEnd(fw)}  ${f.message}`)
}

/** "1 error", "2 warnings". @param {number} n @param {string} word */
export const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`
