// Lint check "secrets": any line the scrubber would redact is an error. Shared rules are loaded into every
// developer's agent and live in git history, so a key in a rule is a leaked key. Findings never echo the value.
import { scrub } from '../scrub.js'

const KNOWN_PREFIX = /^(?:sk-|ghp_|gho_|ghs_|github_pat_|xox[abpr]-|AKIA|AIza|glpat-|npm_|shpat_|sq0atp-|eyJ)/

/**
 * Masks things that look like secrets to the scrubber but are not: env-var references, template
 * placeholders, the scrubber's own markers, and long identifiers (slugs, camelCase names) without random parts.
 * @param {string} line
 */
export function maskBenign(line) {
  return line
    .replace(/\[redacted\]|\[email\]/g, 'x')
    .replace(/\$\{\{[^}]*\}\}/g, '$E') // GitHub Actions expressions
    .replace(/\$\{?[A-Za-z_][A-Za-z0-9_]*\}?/g, '$E') // $VAR, ${VAR}
    .replace(/\b(?:process\.env|os\.environ|ENV)(?:\.[A-Za-z_][A-Za-z0-9_]*|\[[^\]]{1,60}\])/g, 'env')
    .replace(/<[A-Za-z][A-Za-z0-9 _.-]{0,40}>/g, '<p>') // <your-token>
    .replace(/\b(?:x{3,}|X{3,})\b|\*{3,}|\.{3}|…/g, 'x')
    .replace(/[A-Za-z0-9_-]{32,}/g, (tok) => (isIdentifier(tok) ? 'ident' : tok))
}

/** A long token made only of words and numbers (kebab, snake, camel case), not a random string. @param {string} tok */
function isIdentifier(tok) {
  if (KNOWN_PREFIX.test(tok)) return false
  if (!/\d/.test(tok)) return true
  return tok.split(/[-_]/).every((part) => /^[A-Za-z]*$/.test(part) || /^\d+$/.test(part))
}

/** 1-based line numbers that contain a secret-like value. @param {string} text */
export function secretLines(text) {
  const lines = String(text ?? '').split('\n')
  const out = []
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].trim()) continue
    if (scrub(lines[i]).redactions > 0 && scrub(maskBenign(lines[i])).redactions > 0) out.push(i + 1)
  }
  return out
}

/**
 * @param {import('./schema.js').Doc[]} docs
 * @returns {import('./schema.js').Finding[]}
 */
export function checkSecrets(docs) {
  /** @type {import('./schema.js').Finding[]} */
  const out = []
  for (const doc of docs) {
    const lines = secretLines(doc.text)
    if (!lines.length) continue
    const shown = lines.slice(0, 5).join(', ')
    const more = lines.length > 5 ? ` and ${lines.length - 5} more` : ''
    out.push({
      id: 'secrets',
      severity: 'error',
      file: doc.rel,
      message: lines.length === 1
        ? `contains a secret-like value at line ${lines[0]}`
        : `contains secret-like values at lines ${shown}${more}`,
    })
  }
  return out
}
