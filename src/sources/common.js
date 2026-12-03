// Shared helpers for capture sources: change detection, markdown-to-learning text, privacy heuristics, repo roots.
//
// Everything here runs in time linear in its input, and inputs are capped (MAX_SOURCE_BYTES per file,
// MAX_RUN_BYTES parsed per capture run), so a background run after a session stays bounded whatever the files hold.
import { closeSync, fstatSync, openSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { findBlock } from '../compile.js'
import { claudeDir, tildify } from '../paths.js'
import { normalize, run, sha1 } from '../util.js'

/**
 * @typedef {{ tool: string, source: string, file?: string }} Origin
 * @typedef {{ title: string, body: string, scope: string[], origin: Origin }} RawCandidate
 * @typedef {{ candidates: RawCandidate[], hashes: Record<string,string>, files?: number, unchanged?: number, skipped?: string }} SourceResult
 * @typedef {{ sourceHashes?: Record<string,string> }} HashState
 * @typedef {{ force?: boolean, auto?: boolean, transcript?: string }} CollectOpts
 * @typedef {{ text: string, hash: string, changed: boolean, tooLarge?: undefined } | { tooLarge: true }} Source
 */

/** Largest source file read; bigger files are skipped (and counted as skipped). */
export const MAX_SOURCE_BYTES = 64 * 1024
/** Most changed source text parsed in one capture run; the rest waits for the next run. */
export const MAX_RUN_BYTES = 512 * 1024

const TOO_LARGE = /** @type {const} */ ({ tooLarge: true })
let buffer = Buffer.alloc(0)

/**
 * Reads a source file and tells whether its sha1 differs from the one recorded in state. A file over `maxBytes`
 * is not read: the result is `{ tooLarge: true }`, with no hash, so it is skipped every run until it shrinks.
 * @param {string} file @param {HashState} state @param {CollectOpts & { maxBytes?: number }} [opts]
 * @returns {Source | null} null when the file is missing or unreadable
 */
export function readSource(file, state, opts = {}) {
  const max = opts.maxBytes ?? MAX_SOURCE_BYTES
  let fd
  try { fd = openSync(file, 'r') } catch { return null }
  let n = 0
  try {
    const st = fstatSync(fd)
    if (!st.isFile()) return null
    if (st.size > max) return TOO_LARGE
    if (buffer.length < max + 1) buffer = Buffer.alloc(max + 1)
    for (let r; n <= max && (r = readSync(fd, buffer, n, max + 1 - n, null)) > 0;) n += r
  } catch { return null } finally { closeSync(fd) }
  if (n > max) return TOO_LARGE // grew while we read it
  const text = buffer.toString('utf8', 0, n)
  const hash = sha1(text)
  return { text, hash, changed: Boolean(opts.force) || state?.sourceHashes?.[file] !== hash }
}

/** Bytes parsed so far in each capture run, keyed by the run's state object (capture passes one to every source). */
const spent = new WeakMap()

/**
 * Takes `text` from this run's parse budget (MAX_RUN_BYTES). False when the budget is used up: the caller skips
 * the file without recording its hash, so the next run reads it.
 * @param {HashState} state @param {string} text
 */
export function takeBudget(state, text) {
  if (!state || typeof state !== 'object') return true
  const used = spent.get(state) || 0
  const bytes = Buffer.byteLength(text)
  if (used + bytes > MAX_RUN_BYTES) return false
  spent.set(state, used + bytes)
  return true
}

/** The `skipped` note for files over the size limit or the run budget. @param {number} n */
export const skippedNote = (n) => (n ? { skipped: `${n} file${n === 1 ? '' : 's'} over the size limit` } : {})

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
 * Removes closed HTML comments in one pass (a lazy `<!--[\s\S]*?-->` rescans the rest of the text for every
 * unclosed `<!--`). An unclosed comment stays, as with the regex.
 * @param {string} s @param {string} rep
 */
export function stripComments(s, rep) {
  let out = ''
  let i = 0
  for (;;) {
    const a = s.indexOf('<!--', i)
    if (a === -1) break
    const b = s.indexOf('-->', a + 4)
    if (b === -1) break
    out += s.slice(i, a) + rep
    i = b + 3
  }
  return i ? out + s.slice(i) : s
}

/**
 * Strips inline markdown that adds nothing to a rule (links, wikilinks, *emphasis*, comments). Keeps code spans,
 * underscores (`__init__.py`, snake_case) and globs (`src/**`, `**\/*.ts`).
 * Link and wikilink text cannot contain `[`, and bold text cannot contain `**`, so an unclosed `[[`, `[` or `**`
 * scans only up to the next one instead of to the end of the text.
 * @param {string} s
 */
export function cleanInline(s) {
  return oneLine(stripComments(String(s ?? ''), ' ')
    .replace(/\[\[([^\][|]+)(?:\|[^\][]*)?\]\]/g, '$1')
    .replace(/!?\[([^\][]*)\]\([^)\s[\]]*\)/g, '$1')
    .replace(/(^|[\s("'])\*\*(?=[^\s/*.])((?:[^*]|\*(?!\*))+?)(?<=[^\s/*])\*\*(?=[\s).,;:!?"']|$)/g, '$1$2')
    .replace(/(^|[\s("'])\*(?=[^\s/*.])([^*]+?)(?<=[^\s/*])\*(?=[\s).,;:!?"']|$)/g, '$1$2'))
}

const ABBREV = /(?:\b(?:e\.g|i\.e|etc|vs|cf|approx|incl|resp|esp|viz)\.|\b[A-Za-z]\.)$/i

/** Splits text into sentences without breaking on e.g./i.e. or file names. @param {string} text @returns {string[]} */
export function sentences(text) {
  const s = oneLine(text)
  if (!s) return []
  const out = []
  let start = 0
  // A match starts only at the first of a run of . ! ? so a long run is scanned once, not once per character.
  const re = /(?<![.!?])[.!?]+["')\]]*\s+(?=["'`(\[*_~]?[A-Z0-9])/g
  let m
  while ((m = re.exec(s))) {
    // The longest abbreviation is 7 chars; a 13-char window keeps the \b context and stays O(1).
    if (ABBREV.test(s.slice(Math.max(start, m.index - 12), m.index + 1))) continue
    out.push(s.slice(start, m.index + m[0].trimEnd().length).trim())
    start = m.index + m[0].length
  }
  if (start < s.length) out.push(s.slice(start).trim())
  return out.filter(Boolean)
}

/**
 * Capitalizes a sentence that starts with a plain lowercase word ("when writing" -> "When writing"). A start that is a
 * path, file name, flag or code (`db/migrations`, `e.g.`, `npm_config`, `` `x` ``) is left alone.
 * @param {string} s
 */
export const capitalize = (s) => (/^[a-z][a-z']*(?![\w./-])/.test(s) ? s[0].toUpperCase() + s.slice(1) : s)

/** Joins up to `max` sentences, each capitalized, stopping before `maxChars` (always keeps the first). @param {string[]} list */
export function takeSentences(list, max = 3, maxChars = 450) {
  const out = []
  let len = 0
  for (const s of list) {
    if (out.length >= max || (out.length && len + s.length + 1 > maxChars)) break
    out.push(capitalize(s))
    len += s.length + 1
  }
  return out.join(' ')
}

/** Trims trailing whitespace and . ; : , ! (a loop: `/[\s.;:,!]+$/` rescans every inner run). @param {string} s */
const stripEnd = (s) => {
  let i = s.length
  while (i > 0 && ' \t\n\r.;:,!'.includes(s[i - 1])) i--
  return s.slice(0, i)
}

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
  // Drop the agentlore block exactly as compile finds it: marker lines outside code fences, from the first begin to
  // the last end. A marker quoted inside a line or a fence is not a boundary.
  const block = findBlock(text)
  if (block) text = text.slice(0, block.start) + text.slice(block.end)
  text = stripComments(text.replace(/^---\n[\s\S]*?\n---\n/, ''), '')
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
    const b = line.match(/^(\s*)(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?([\s\S]*)/)
    if (b) {
      flushPara()
      if (b[1].length >= 2 && cur !== null) cur += (cur.endsWith(':') || cur.endsWith(';') ? ' ' : '; ') + b[2]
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

// I, me, my, mine, myself as words, not inside a path, file name or flag (`/me`, `my-app`, `me.js`, `I/O`).
const FIRST_PERSON = /(?<![\w/.-])(?:I(?:[’'](?:m|ve|d|ll))?|[Mm][Ee]|[Mm][Yy]|[Mm]ine|[Mm]yself)(?![\w/-]|\.\w)/

/**
 * True when text is written in the first person ("Run lint before asking me to review", "I like tabs"): a personal
 * preference in a local instruction file, not a team rule. Code spans are ignored (`` `me` `` is an identifier).
 * @param {string} text
 */
export const firstPerson = (text) => FIRST_PERSON.test(String(text ?? '').replace(/`[^`\n]*`/g, ' '))

/** Word set used for similarity; mirrors util.similarity (words of 3+ chars after normalize). @param {string} s */
export const wordSet = (s) => new Set(normalize(s).split(' ').filter((w) => w.length > 2))

/** Jaccard similarity of two word sets; same result as util.similarity on the source strings. @param {Set<string>} a @param {Set<string>} b */
export function jaccard(a, b) {
  if (!a.size || !b.size) return 0
  let inter = 0
  for (const w of a) if (b.has(w)) inter++
  return inter / (a.size + b.size - inter)
}
