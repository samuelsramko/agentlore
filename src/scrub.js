// Removes secrets and personal data from a learning before it leaves the machine. See SPEC.md "Scrubbing".
import { home } from './paths.js'

const R = '[redacted]'

/** @type {Array<[RegExp, string]>} order matters: specific before generic */
const PATTERNS = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, R],
  [/\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@[^\s'"]+/gi, R], // URL with user:password
  [/\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqp|mssql):\/\/[^\s'"]+/gi, R],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, R], // JWT
  [/\b(?:sk-ant-[A-Za-z0-9_-]{10,}|sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|ghs_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abpr]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|glpat-[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{30,}|shpat_[A-Fa-f0-9]{32}|sq0atp-[A-Za-z0-9_-]{20,})\b/g, R],
  [/\b((?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|auth)\s*[:=]\s*)(["']?)[^\s"',;]{4,}\2/gi, `$1${R}`],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/g, `$1 ${R}`],
]

const EMAIL = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g
const HIGH_ENTROPY = /\b[A-Za-z0-9+/_=-]{32,}\b/g

/** Shannon entropy in bits per char. @param {string} s */
function entropy(s) {
  const counts = new Map()
  for (const c of s) counts.set(c, (counts.get(c) || 0) + 1)
  let h = 0
  for (const n of counts.values()) { const p = n / s.length; h -= p * Math.log2(p) }
  return h
}

/**
 * @param {string} text
 * @returns {{ text: string, redactions: number }}
 */
export function scrub(text) {
  let out = String(text ?? '')
  let redactions = 0
  for (const [re, rep] of PATTERNS) {
    out = out.replace(re, (...m) => { redactions++; return typeof rep === 'string' ? rep.replace(/\$(\d)/g, (_, i) => m[Number(i)] ?? '') : rep })
  }
  out = out.replace(EMAIL, () => { redactions++; return '[email]' })
  out = out.replace(HIGH_ENTROPY, (m) => {
    if (m.includes('/') && m.split('/').length > 2) return m // a path, not a token
    // Identifiers: words joined by - or _ (kebab, snake, SCREAMING_SNAKE), camelCase or PascalCase names.
    if (/^[A-Za-z][a-z0-9]*(?:[-_][A-Za-z0-9][a-z0-9]*)+$/.test(m) || /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(m)) return m
    if (/^(?:[A-Z]?[a-z]+)(?:[A-Z][a-z]+|\d{1,4})+$/.test(m)) return m
    // Paths and file names (e.g. 20261201120000_add_ledger_entries, src/feature-v2-flags): mostly real words.
    const parts = m.split(/[/_.-]+/).filter(Boolean)
    if (parts.length >= 3 && parts.filter((p) => /^[A-Za-z]{3,}$/.test(p)).length * 2 >= parts.length) return m
    // A real token mixes letters and digits; pure words or pure hex-free text is not one.
    if (!/[0-9]/.test(m) || !/[A-Za-z]/.test(m)) return m
    if (entropy(m) < (m.length < 40 ? 4.0 : 3.7)) return m
    redactions++
    return R
  })
  const h = home()
  if (h && h.length > 1) out = out.split(h).join('~')
  out = out.replace(/\/(?:Users|home)\/[A-Za-z0-9._-]+/g, '~')
  return { text: out, redactions }
}

/** True when the scrubber would change the text (used by lint). @param {string} text */
export const hasSecrets = (text) => scrub(text).redactions > 0
