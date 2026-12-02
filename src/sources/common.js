// Shared helpers for capture sources: change detection, markdown-to-learning text, privacy heuristics, repo roots.
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { BEGIN, END } from '../compile.js'
import { claudeDir, tildify } from '../paths.js'
import { normalize, run, sha1 } from '../util.js'

/**
 * @typedef {{ tool: string, source: string, file?: string }} Origin
 * @typedef {{ title: string, body: string, scope: string[], origin: Origin }} RawCandidate
 * @typedef {{ candidates: RawCandidate[], hashes: Record<string,string>, files?: number, unchanged?: number, skipped?: string }} SourceResult
 * @typedef {{ sourceHashes?: Record<string,string> }} HashState
 * @typedef {{ force?: boolean, auto?: boolean, transcript?: string }} CollectOpts
 */

/**
 * Reads a source file and tells whether its sha1 differs from the one recorded in state.
 * @param {string} file @param {HashState} state @param {CollectOpts} [opts]
 * @returns {{ text: string, hash: string, changed: boolean } | null} null when the file is missing or unreadable
 */
export function readSource(file, state, opts = {}) {
  let text
  try { text = readFileSync(file, 'utf8') } catch { return null }
  const hash = sha1(text)
  return { text, hash, changed: Boolean(opts.force) || state?.sourceHashes?.[file] !== hash }
}

/** @param {string} p */
export const isDir = (p) => { try { return statSync(p).isDirectory() } catch { return false } }

/**
 * A path safe to show in a candidate: repo files relative to the root, everything else with ~ for home and the
 * Claude project key (which embeds the user's absolute path) replaced by <project>.
 * @param {string} file @param {string} [root]
 */
export function displayPath(file, root) {
  if (root && file.startsWith(root + '/')) return file.slice(root.length + 1)
  let p = file
  const cd = claudeDir()
  if (p.startsWith(cd + '/projects/')) p = cd + '/projects/<project>/' + p.slice(cd.length + '/projects/'.length).split('/').slice(1).join('/')
  return tildify(p).replace(/\/(?:Users|home)\/[^/]+/g, '~')
}

/**
 * The repo root plus its real path and, for a linked git worktree, the main worktree's root.
 * Claude Code keys auto memory by the main repository, so a linked worktree shares it.
 * @param {string} root @returns {string[]}
 */
export function repoRoots(root) {
  /** @type {string[]} */
  const out = []
  const add = (/** @type {string} */ p) => { if (p && !out.includes(p)) out.push(p) }
  add(root)
  try { add(realpathSync(root)) } catch {}
  const main = mainWorktreeRoot(root)
  add(main)
  if (main) { try { add(realpathSync(main)) } catch {} }
  return out
}

/** Main worktree root of a linked worktree ('' otherwise). Reads .git files; falls back to git. @param {string} root */
export function mainWorktreeRoot(root) {
  const dotgit = join(root, '.git')
  let text = ''
  try { if (statSync(dotgit).isDirectory()) return ''; text = readFileSync(dotgit, 'utf8') } catch { return '' }
  const m = text.match(/^gitdir:\s*(.+?)\s*$/m)
  if (!m) return ''
  const gitdir = resolve(root, m[1])
  let common = ''
  try { common = resolve(gitdir, readFileSync(join(gitdir, 'commondir'), 'utf8').trim()) } catch {}
  if (!common) {
    const r = run('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: root, timeout: 5000 })
    if (r.code === 0) common = r.stdout.trim()
  }
  return common && basename(common) === '.git' ? dirname(common) : ''
}

// ---------------------------------------------------------------------------------------------------------------
// Text

/** @param {string} s */
export const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim()

/**
 * Strips inline markdown that adds nothing to a rule (links, wikilinks, *emphasis*, comments). Keeps code spans,
 * underscores (`__init__.py`, snake_case) and globs (`src/**`, `**\/*.ts`).
 * @param {string} s
 */
export function cleanInline(s) {
  return oneLine(String(s ?? '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g, '$1')
    .replace(/!?\[([^\]]*)\]\([^)\s]*\)/g, '$1')
    .replace(/(^|[\s("'])\*\*(?=[^\s/*.])(.+?)(?<=[^\s/*])\*\*(?=[\s).,;:!?"']|$)/g, '$1$2')
    .replace(/(^|[\s("'])\*(?=[^\s/*.])([^*]+?)(?<=[^\s/*])\*(?=[\s).,;:!?"']|$)/g, '$1$2'))
}

const ABBREV = /(?:\b(?:e\.g|i\.e|etc|vs|cf|approx|incl|resp|esp|viz)\.|\b[A-Za-z]\.)$/i

/** Splits text into sentences without breaking on e.g./i.e. or file names. @param {string} text @returns {string[]} */
export function sentences(text) {
  const s = oneLine(text)
  if (!s) return []
  const out = []
  let start = 0
  const re = /[.!?]+["')\]]*\s+(?=["'`(\[*_~]?[A-Z0-9])/g
  let m
  while ((m = re.exec(s))) {
    if (ABBREV.test(s.slice(start, m.index + 1))) continue
    out.push(s.slice(start, m.index + m[0].trimEnd().length).trim())
    start = m.index + m[0].length
  }
  if (start < s.length) out.push(s.slice(start).trim())
  return out.filter(Boolean)
}

/** Joins up to `max` sentences, stopping before `maxChars` (always keeps the first). @param {string[]} list */
export function takeSentences(list, max = 3, maxChars = 450) {
  const out = []
  let len = 0
  for (const s of list) {
    if (out.length >= max || (out.length && len + s.length + 1 > maxChars)) break
    out.push(s)
    len += s.length + 1
  }
  return out.join(' ')
}

const stripEnd = (/** @type {string} */ s) => s.replace(/[\s.;:,!]+$/, '')

/**
 * Cuts at the best separator outside brackets and quotes before `max` chars, else at a word boundary.
 * @param {string} s @param {number} max
 */
function cut(s, max) {
  if (s.length <= max) return s
  let depth = 0
  let quote = ''
  /** @type {Record<string, number>} */
  const best = {}
  const seps = [' — ', ' – ', ' - ', '; ', ', ', ' (']
  for (let i = 0; i < Math.min(s.length, max); i++) {
    const c = s[i]
    if (quote) { if (c === quote) quote = ''; continue }
    if (c === '"' || c === '`') { quote = c; continue }
    if (c === '(' || c === '[' || c === '{') { if (depth === 0 && i >= 20 && best[' ('] === undefined) best[' ('] = i; depth++; continue }
    if (c === ')' || c === ']' || c === '}') { depth = Math.max(0, depth - 1); continue }
    if (depth || i < 20) continue
    for (const sep of seps) if (sep !== ' (' && best[sep] === undefined && s.startsWith(sep, i)) best[sep] = i
  }
  for (const sep of seps) if (best[sep] !== undefined) return s.slice(0, best[sep])
  const sp = s.lastIndexOf(' ', max)
  return s.slice(0, sp > 20 ? sp : max)
}

/**
 * Turns a name, description or first sentence into a short imperative title.
 * @param {string} text @param {number} [max] @returns {{ title: string, truncated: boolean }}
 */
export function titleInfo(text, max = 80) {
  let s = stripEnd(sentences(cleanInline(text))[0] || '')
  s = s
    .replace(/^(?:note|rule|feedback|lesson|learned|learning|tip|reminder|important|gotcha|convention)\s*[:\-–—]\s*/i, '')
    .replace(/^(?:please\s+)?remember\s+(?:to\s+|that\s+)?/i, '')
    .replace(/^(?:the\s+)?(?:user|developer|team)\s+(?:always\s+)?(prefers|likes|wants|asked(?:\s+(?:me|us|you))?|asks|requires|expects|said|says)\s+(?:that\s+|to\s+|us\s+to\s+|me\s+to\s+|you\s+to\s+)?/i,
      (_m, verb) => (/^(?:prefers|likes)$/i.test(verb) ? 'Prefer ' : ''))
    .replace(/^(?:you|we|i)\s+(?:should|must|need\s+to|have\s+to)\s+/i, '')
  const whole = stripEnd(s)
  s = stripEnd(cut(whole, max))
  return { title: s ? s[0].toUpperCase() + s.slice(1) : '', truncated: s.length < whole.length }
}

/** @param {string} text */
export const toTitle = (text) => titleInfo(text).title

/** A title and a 1-3 sentence body from one learning text. @param {string} text */
export function splitLearning(text) {
  const ss = sentences(cleanInline(text))
  if (!ss.length) return { title: '', body: '' }
  const { title, truncated } = titleInfo(ss[0])
  return { title, body: takeSentences(truncated ? ss : ss.slice(1)) }
}

const VERBS = new Set(('use run prefer avoid never always do dont keep add check write put call make set read ensure follow ' +
  'open push commit test start stop wrap return import export name store send log include exclude skip treat verify ' +
  'validate pin rebase merge build deploy install update remove delete create document prefix mark ask pass convert ' +
  'quote escape handle catch throw guard limit reuse split sort cache review before when if after only leave let ' +
  'look search grep restart retry rerun regenerate migrate bump tag release lint format type annotate mock stub ' +
  'commit reset rename move copy fetch pull query load save await batch configure enable disable require').split(' '))

/** True when a sentence reads like an instruction. @param {string} s */
export function isImperative(s) {
  const w = cleanInline(s).toLowerCase().replace(/^[^a-z]+/, '').replace(/'/g, '').split(/[\s,:]+/)
  return VERBS.has(w[0]) || (w[0] === 'do' && w[1] === 'not')
}

/**
 * Splits markdown into learning texts: bullet items (with their nested bullets) and short paragraphs.
 * Skips the agentlore block, front matter, headings, code fences, tables and HTML comments.
 * @param {string} md @returns {string[]}
 */
export function extractItems(md) {
  let text = String(md ?? '').replace(/\r\n/g, '\n').replace(/^﻿/, '')
  for (let s = text.indexOf(BEGIN), e = text.indexOf(END); s !== -1 && e > s; s = text.indexOf(BEGIN), e = text.indexOf(END)) {
    text = text.slice(0, s) + text.slice(e + END.length)
  }
  text = text.replace(/^---\n[\s\S]*?\n---\n/, '').replace(/<!--[\s\S]*?-->/g, '')
  /** @type {string[]} */
  const items = []
  /** @type {string[]} */
  let para = []
  /** @type {string|null} */
  let cur = null
  let fence = false
  const flushPara = () => {
    const p = para.join(' ').trim()
    para = []
    if (p && p.length <= 400 && sentences(p).length <= 3 && !p.endsWith(':')) items.push(p)
  }
  const flushItem = () => {
    if (cur !== null) { const t = cur.trim(); if (t && !t.endsWith(':')) items.push(t) }
    cur = null
  }
  for (const line of text.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) { fence = !fence; flushPara(); flushItem(); continue }
    if (fence) continue
    if (!line.trim() || /^\s*#{1,6}\s/.test(line) || /^\s*\|/.test(line) || /^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { flushPara(); flushItem(); continue }
    const b = line.match(/^(\s*)(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.*)$/)
    if (b) {
      flushPara()
      if (b[1].length >= 2 && cur !== null) cur += (/[:;]$/.test(cur) ? ' ' : '; ') + b[2]
      else { flushItem(); cur = b[2] }
      continue
    }
    if (cur !== null && /^\s+\S/.test(line)) { cur += ' ' + line.trim(); continue }
    flushItem()
    para.push(line.replace(/^\s*>\s?/, '').trim())
  }
  flushPara()
  flushItem()
  return items.map(cleanInline).filter((t) => t.split(' ').length >= 3)
}

// ---------------------------------------------------------------------------------------------------------------
// Privacy

// Kept narrow on purpose: words like "health check", "flutter doctor", passport.js or saga "compensation" are
// ordinary engineering terms, so medical, money and identity words only count after "my/his/her".
const PERSONAL = [
  /\b(?:job (?:search|hunt|offers?|applications?|interviews?)|new job|salar(?:y|ies)|payslips?|pay ?(?:rise|raise)|compensation package|recruiters?|headhunters?|cover letter|cv|résumé|hiring manager)\b/i,
  /\b(?:sick (?:leave|day)|therapist|pregnan(?:t|cy)|burn-?out|parental leave|maternity|paternity)\b/i,
  /\b(?:wife|husband|girlfriend|boyfriend|fianc[ée]e?)\b/i,
  /\b(?:my|his|her) (?:partner|kids?|children|son|daughter|family|mother|father|mom|dad|parents|health|illness|diagnosis|therapy|medication|doctor|dentist|hospital|surgery|birthday|phone|passport|mortgage|taxes|tax return|bank|salary|vacation|holiday)\b/i,
  /\b(?:home address|social security number|personal (?:life|finances?|matters?)|private (?:life|matters?))\b/i,
]

const NOT_NAMES = new Set(('The This That These Those It He She They We You User Users Claude Codex Cursor Copilot Gemini ' +
  'Windsurf Git GitHub GitLab Team Everyone Nobody Agent Model Node Docker Google Slack Linear Jira Sentry Postgres ' +
  'Python Rust Java Kotlin Swift Apple Android Chrome Firefox Safari Vercel Netlify Heroku Stripe Each Every Some Also').split(' '))

const NAME_VERB = /\b([A-Z][a-z]{2,})(?:'s)? (?:said|says|asked|asks|told|tells|wants|wanted|prefers|preferred|mentioned|thinks|thought|complained|suggested|requested|insists)\b/g
// Verbs that start a sentence are matched capitalized too, except ones that also begin product nouns
// ("Message Queue", "Email Templates", "Contact Form"). The name must be capitalized.
const VERB_NAME = /\b(?:[Aa]sk|[Pp]ing|[Tt]ell|[Tt]hank|[Bb]lame|[Aa]ccording to|message|email|dm|cc|contact) ([A-Z][a-z]{2,})\b/g
const ROLE_NAME = /\b(?:[Cc]olleague|[Cc]o-?worker|[Mm]anager|[Bb]oss|[Tt]eammate|[Rr]ecruiter|CTO|CEO|[Ff]ounder) ([A-Z][a-z]{2,})\b/g

/** Heuristic: text about a person's private life, career or health, or naming people. @param {string} text */
export function looksPersonal(text) {
  const t = String(text ?? '')
  const words = t.replace(/[-_]+/g, ' ')
  if (PERSONAL.some((re) => re.test(words))) return true
  for (const re of [NAME_VERB, VERB_NAME, ROLE_NAME]) {
    re.lastIndex = 0
    for (const m of t.matchAll(re)) if (!NOT_NAMES.has(m[1])) return true
  }
  return false
}

/** Word set used for similarity; mirrors util.similarity (words of 3+ chars after normalize). @param {string} s */
export const wordSet = (s) => new Set(normalize(s).split(' ').filter((w) => w.length > 2))

/** Jaccard similarity of two word sets; same result as util.similarity on the source strings. @param {Set<string>} a @param {Set<string>} b */
export function jaccard(a, b) {
  if (!a.size || !b.size) return 0
  let inter = 0
  for (const w of a) if (b.has(w)) inter++
  return inter / (a.size + b.size - inter)
}
