// Lint check "secrets": any line the scrubber would redact is an error. Shared rules are loaded into every
// developer's agent and live in git history, so a key in a rule is a leaked key. Findings never echo the value.
import { hasVendorToken, scrub } from '../scrub.js'

/**
 * True when a placeholder's inner text is itself a secret (`$ghp_...`, `<AKIA...>`). Nothing under 8 chars is
 * (the shortest the scrubber finds is `token=abcd`), which keeps a line of many short references cheap.
 * @param {string} inner
 */
const looksSecret = (inner) => inner.length >= 8 && (hasVendorToken(inner) || scrub(inner, { maxChars: Infinity }).redactions > 0)

/** A variable name: SCREAMING_SNAKE, lower_snake or camelCase, no mix of random case and digits. @param {string} s */
const varName = (s) => /^[A-Z_][A-Z0-9_]*$/.test(s) || /^[a-z_][a-z0-9_]*$/.test(s) || /^[a-z]+(?:[A-Z][a-z]+)*$/.test(s)

/**
 * Masks things that look like secrets to the scrubber but are not: env-var references, template placeholders
 * and the scrubber's own markers. A mask applies only when the text inside does not itself look like a secret,
 * so `$ghp_...`, `${AKIA...}` or `<ghp_...>` stay visible. Long identifiers need no mask: the scrubber already
 * leaves runs made of words alone.
 * @param {string} line
 */
export function maskBenign(line) {
  return line
    .replace(/\[redacted\]|\[email\]/g, 'x')
    .replace(/\$\{\{([^{}]*)\}\}/g, (m, inner) => (looksSecret(inner) ? m : '$E')) // GitHub Actions expressions
    .replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (m, inner) => (varName(inner) && !looksSecret(inner) ? '$E' : m)) // $VAR, ${VAR}
    .replace(/\b(?:process\.env|os\.environ|ENV)(?:\.([A-Za-z_][A-Za-z0-9_]*)|\[([^\]]{1,60})\])/g,
      (m, prop, index) => (looksSecret(prop ?? index) ? m : 'env'))
    .replace(/<([A-Za-z][A-Za-z0-9 _.-]{0,40})>/g, (m, inner) => (/\d/.test(inner) || looksSecret(inner) ? m : '<p>')) // <your-token>
    .replace(/\b(?:x{3,}|X{3,})\b|\*{3,}|\.{3}|…/g, 'x')
}

/** 1-based line numbers that contain a secret-like value. @param {string} text */
export function secretLines(text) {
  const lines = String(text ?? '').split('\n')
  const out = []
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].trim()) continue
    const opts = { maxChars: Infinity } // lint reads whole lines; the scrubber is linear, so no cut is needed
    if (scrub(lines[i], opts).redactions > 0 && scrub(maskBenign(lines[i]), opts).redactions > 0) out.push(i + 1)
  }
  return out
}

const PLACEHOLDER = /\[(?:redacted|email)\]/

/**
 * 1-based line numbers that hold the scrubber's placeholder `[redacted]` or `[email]` outside a code span: text that
 * had a secret or an address cut out of it. Capture drops such learnings, so one in a rule was pasted or edited in.
 * @param {string} text
 */
export function placeholderLines(text) {
  const lines = String(text ?? '').split('\n')
  const out = []
  for (let i = 0; i < lines.length; i++) {
    if (PLACEHOLDER.test(lines[i]) && PLACEHOLDER.test(lines[i].replace(/`[^`\n]*`/g, ' '))) out.push(i + 1)
  }
  return out
}

/**
 * Lint check "redacted" (warning): a rule or decision that still holds `[redacted]` or `[email]`. The placeholder
 * tells every agent that a secret belonged there, and the sentence around it rarely makes sense without it.
 * @param {import('./schema.js').Doc[]} docs
 * @returns {import('./schema.js').Finding[]}
 */
export function checkPlaceholders(docs) {
  /** @type {import('./schema.js').Finding[]} */
  const out = []
  for (const doc of docs) {
    const lines = placeholderLines(doc.text)
    if (!lines.length) continue
    const where = lines.length === 1 ? `line ${lines[0]}` : `lines ${lines.slice(0, 5).join(', ')}${lines.length > 5 ? ` and ${lines.length - 5} more` : ''}`
    out.push({
      id: 'redacted',
      severity: 'warning',
      file: doc.rel,
      message: `[redacted] or [email] at ${where}: a secret or an address was cut out of this text; rewrite it without the value or delete it`,
    })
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
