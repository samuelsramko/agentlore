import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, rmSync } from 'node:fs'
import { basename, dirname, join, relative, sep } from 'node:path'
import { parse, stringify } from './frontmatter.js'
import { confirmationsDir, ctxDir, decisionsDir, rulesDir } from './paths.js'
import { sha1, slugify, today, writeFileAtomic } from './util.js'

/**
 * `confirmed`: the authors of the item's confirmation files, once attachConfirmations has run.
 * @typedef {{ id: string, file: string, rel: string, data: Record<string, any>, body: string, confirmed?: string[] }} Item
 * @typedef {{ rel: string, reason: string }} Skipped
 * @typedef {{ author: string, rel: string, text: string }} Confirmation
 * @typedef {{ kind: 'rule'|'decision', id: string, rel: string }} ConfirmationFolder
 * `stray`: entries under confirmations/ that are not `<rules|decisions>/<id>/<author>.md` (lint warns, nothing reads them).
 * @typedef {{ rules: Map<string, Confirmation[]>, decisions: Map<string, Confirmation[]>, folders: ConfirmationFolder[],
 *   skipped: Skipped[], stray: string[] }} Confirmations
 */

export const SYMLINK_NOT_ALLOWED = 'symlink not allowed'
export const NOT_REGULAR = 'not a regular file'
/**
 * Largest rule or decision file read (the same cap as a capture source, MAX_SOURCE_BYTES in sources/common.js). A
 * rule body is at most 1,200 characters, so a bigger file is never a valid rule, and reading it would slow down every
 * SessionStart hook: it is skipped, and lint reports it.
 */
export const MAX_FILE_BYTES = 64 * 1024
export const TOO_LARGE = 'larger than 64 KB'

/** @param {string} path @returns {import('node:fs').Stats | null} */
const lstat = (path) => { try { return lstatSync(path) } catch { return null } }

let buffer = Buffer.alloc(0)

/**
 * The text of a regular file of at most `max` bytes, without following a symlink; null when it is bigger (also when
 * it grew after it was listed), not a regular file, or unreadable.
 * @param {string} file @param {number} [max]
 * @returns {string | null}
 */
export function readCapped(file, max = MAX_FILE_BYTES) {
  let fd
  try { fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)) } catch { return null }
  let n = 0
  try {
    const st = fstatSync(fd)
    if (!st.isFile() || st.size > max) return null
    if (buffer.length < max + 1) buffer = Buffer.alloc(max + 1)
    for (let r; n <= max && (r = readSync(fd, buffer, n, max + 1 - n, null)) > 0;) n += r
  } catch { return null } finally { closeSync(fd) }
  return n > max ? null : buffer.toString('utf8', 0, n)
}

/**
 * The first component of `dir` below `root` that is a symlink ('' when none; `root` itself is not checked).
 * @param {string} root @param {string} dir
 */
function linkOnPath(root, dir) {
  let cur = root
  for (const part of relative(root, dir).split(sep).filter(Boolean)) {
    cur = join(cur, part)
    if (lstat(cur)?.isSymbolicLink()) return cur
  }
  return ''
}

/**
 * The rule or decision files of `dir`, plus what was skipped: a symlinked .agentlore/ or rules/decisions directory
 * (nothing in it is read), and entries that are symlinks, not regular files, or over MAX_FILE_BYTES. Symlinks are
 * never followed, so a committed link to a file outside the repo can never reach a compiled block or a pull request.
 * @param {string} dir @param {string} root @returns {{ files: string[], skipped: Skipped[] }}
 */
function scanDir(dir, root) {
  const link = linkOnPath(root, dir)
  if (link) return { files: [], skipped: [{ rel: relative(root, link), reason: SYMLINK_NOT_ALLOWED }] }
  if (!lstat(dir)?.isDirectory()) return { files: [], skipped: [] }
  /** @type {string[]} */
  const files = []
  /** @type {Skipped[]} */
  const skipped = []
  for (const f of readdirSync(dir).sort()) {
    if (!f.endsWith('.md') || f.startsWith('.') || f.toLowerCase() === 'readme.md') continue
    const file = join(dir, f)
    const st = lstat(file)
    if (st?.isFile() && st.size <= MAX_FILE_BYTES) files.push(file)
    else skipped.push({ rel: relative(root, file), reason: st?.isSymbolicLink() ? SYMLINK_NOT_ALLOWED : st?.isFile() ? TOO_LARGE : NOT_REGULAR })
  }
  return { files, skipped }
}

/** @param {string} dir @param {string} root @returns {Item[]} */
function loadDir(dir, root) {
  /** @type {Item[]} */
  const out = []
  for (const file of scanDir(dir, root).files) {
    const text = readCapped(file)
    if (text === null) continue // replaced or grown since it was listed
    const { data, body } = parse(text)
    const id = String(data.id ?? basename(file, '.md'))
    out.push({ id, file, rel: relative(root, file), data, body: body.trim() })
  }
  return out
}

/**
 * Every symlink under .agentlore/ (8 levels deep at most, as promote checks), with .agentlore/ itself.
 * @param {string} root @returns {string[]} paths relative to root
 */
function linksUnder(root) {
  /** @type {string[]} */
  const out = []
  /** @param {string} rel @param {number} depth */
  const walk = (rel, depth) => {
    const st = lstat(join(root, rel))
    if (!st) return
    if (st.isSymbolicLink()) { out.push(rel); return }
    if (!st.isDirectory() || depth > 8) return
    let names = []
    try { names = readdirSync(join(root, rel)).sort() } catch { return }
    for (const e of names) walk(join(rel, e), depth + 1)
  }
  walk(relative(root, ctxDir(root)), 0)
  return out
}

/**
 * What loadRules, loadDecisions and loadConfirmations skip (a symlink, not a regular file, over 64 KB), plus every
 * other symlink under .agentlore/, which makes promote refuse to commit. Lint reports each one as an error.
 * @param {string} root @param {{ links?: boolean }} [opts] links: false lists only the skipped rules and decisions
 * @returns {Skipped[]}
 */
export function listSkipped(root, opts = {}) {
  const links = opts.links === false ? [] : linksUnder(root).map((rel) => ({ rel, reason: SYMLINK_NOT_ALLOWED }))
  const confirmations = opts.links === false ? [] : loadConfirmations(root).skipped
  return [...scanDir(rulesDir(root), root).skipped, ...scanDir(decisionsDir(root), root).skipped, ...confirmations, ...links]
    .filter((s, i, all) => all.findIndex((o) => o.rel === s.rel) === i)
}

/** @param {string} root */
export const loadRules = (root) => loadDir(rulesDir(root), root)
/** @param {string} root */
export const loadDecisions = (root) => loadDir(decisionsDir(root), root)

/** @param {any} v @returns {string[]} */
export const asList = (v) => (Array.isArray(v) ? v.map(String) : v == null || v === '' ? [] : [String(v)])

/** Global rules have scope ["**"] (or none). @param {Item} r */
export const isGlobal = (r) => { const s = asList(r.data.scope); return s.length === 0 || (s.length === 1 && s[0] === '**') }

/** @param {Item} r @param {string} [on] */
export function isActiveRule(r, on = today()) {
  if (String(r.data.status ?? 'approved') === 'proposed') return false
  const exp = r.data.expires ? String(r.data.expires) : ''
  return !exp || exp >= on
}

/** @param {Item} d */
export const isActiveDecision = (d) => String(d.data.status ?? '') === 'accepted'

/** First sentence of the "## Decision" section, or of the body. @param {Item} d */
export function decisionSummary(d) {
  const m = d.body.match(/##\s*Decision\s*\n+([\s\S]*?)(\n##\s|$)/i)
  const text = (m ? m[1] : d.body).replace(/\s+/g, ' ').trim()
  const s = text.match(/^(.+?[.!?])(\s|$)/)
  return (s ? s[1] : text).slice(0, 300)
}

/** Next 4-digit decision number. @param {string} root */
export function nextDecisionNumber(root) {
  const nums = loadDecisions(root).map((d) => parseInt(String(d.data.id ?? d.id), 10)).filter((n) => !Number.isNaN(n))
  return String((nums.length ? Math.max(...nums) : 0) + 1).padStart(4, '0')
}

/** Unique rule id from a title. @param {string} root @param {string} title */
export function newRuleId(root, title) {
  const base = slugify(title)
  const taken = new Set(loadRules(root).map((r) => r.id))
  let id = base
  for (let i = 2; taken.has(id); i++) id = `${base}-${i}`
  return id
}

/** @param {string} root @param {Record<string, any>} data @param {string} body @returns {string} the file path */
export function writeRule(root, data, body) {
  const file = join(rulesDir(root), `${data.id}.md`)
  writeFileAtomic(file, stringify(data, body), undefined, root)
  return file
}

/** @param {string} root @param {Record<string, any>} data @param {string} body */
export function writeDecision(root, data, body) {
  const file = join(decisionsDir(root), `${data.id}-${slugify(String(data.title))}.md`)
  writeFileAtomic(file, stringify(data, body), undefined, root)
  return file
}

// --- confirmations -----------------------------------------------------------------------------------------------
//
// When another developer's agent learns a rule or decision the team already has, promote does not edit the item's
// file (two such pull requests open at once would both change its `seen` and `authors` lines and conflict). It adds
// one small file per developer instead: .agentlore/confirmations/rules/<rule-id>/<author-slug>.md (decisions:
// confirmations/decisions/<NNNN>/...), holding the author's name and the date. Parallel confirmations add different
// files, so they never conflict. A rule's `seen` counts them: see seenOf and authorsOf.

/** The confirmation folders per kind, under .agentlore/confirmations/. */
const CONFIRMATION_KINDS = /** @type {const} */ ([['rule', 'rules'], ['decision', 'decisions']])

/** @param {unknown} v */
const oneLine = (v) => String(v ?? '').replace(/\s+/g, ' ').trim()

/** A YYYY-MM-DD string (the shape only; lint checks the calendar). @param {unknown} v */
const isDate = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)

/** A four-digit decision id, or '' for any other id. @param {Item} d */
export function decisionId(d) {
  const id = String(d.data.id ?? '').trim()
  return /^\d{4}$/.test(id) ? id : ''
}

/**
 * The folder name of an item's confirmations: a rule's file name without `.md` (its id; lint fails a rule whose id
 * differs), a decision's four-digit id (else its file name). Always one path segment, whatever the front matter says.
 * @param {Item} item @param {'rule'|'decision'} kind
 */
export const confirmationKey = (item, kind) => (kind === 'decision' && decisionId(item)) || basename(item.rel || item.file, '.md')

/**
 * The part of a confirmation's file name that names the author: the slug of the name, or `author-<hash>` for a name
 * with no letter or digit a slug keeps.
 * @param {string} name
 */
export function authorSlug(name) {
  const s = String(name ?? '')
  return /[A-Za-z0-9]/.test(s.normalize('NFKD')) ? slugify(s, 40) : `author-${sha1(s).slice(0, 8)}`
}

/**
 * Every confirmation file, by kind and folder name, plus each folder (for the orphan check), what was skipped (a
 * symlinked folder or file, never followed; a file that is not regular, or one over 64 KB) and stray entries. Only
 * `<rules|decisions>/<id>/<name>.md` files count (not a README.md). The author is the file's `author` value, else its
 * name without `.md`.
 * @param {string} root @returns {Confirmations}
 */
export function loadConfirmations(root) {
  /** @type {Confirmations} */
  const out = { rules: new Map(), decisions: new Map(), folders: [], skipped: [], stray: [] }
  const top = confirmationsDir(root)
  const link = linkOnPath(root, top)
  if (link) { out.skipped.push({ rel: relative(root, link), reason: SYMLINK_NOT_ALLOWED }); return out }
  if (!lstat(top)?.isDirectory()) return out
  /** @param {string} path */
  const skip = (path) => {
    const st = lstat(path)
    out.skipped.push({ rel: relative(root, path), reason: st?.isSymbolicLink() ? SYMLINK_NOT_ALLOWED : st?.isFile() ? TOO_LARGE : NOT_REGULAR })
  }
  /** @param {string} dir */
  const names = (dir) => { try { return readdirSync(dir).filter((n) => !n.startsWith('.')).sort() } catch { return [] } }
  /** @param {string} path */
  const stray = (path) => { if (lstat(path)?.isSymbolicLink()) skip(path); else out.stray.push(relative(root, path)) }
  const kinds = new Set(CONFIRMATION_KINDS.map(([, sub]) => sub))
  for (const n of names(top)) if (!kinds.has(n)) stray(join(top, n))
  for (const [kind, sub] of CONFIRMATION_KINDS) {
    const dir = join(top, sub)
    const st = lstat(dir)
    if (st?.isSymbolicLink()) { skip(dir); continue }
    if (!st?.isDirectory()) { if (st) stray(dir); continue }
    for (const id of names(dir)) {
      const folder = join(dir, id)
      const fst = lstat(folder)
      if (fst?.isSymbolicLink()) { skip(folder); continue }
      if (!fst?.isDirectory()) { stray(folder); continue }
      /** @type {Confirmation[]} */
      const list = []
      for (const f of names(folder)) {
        const file = join(folder, f)
        if (!f.endsWith('.md') || f.toLowerCase() === 'readme.md') { stray(file); continue }
        const text = readCapped(file) // null for a symlink (never followed), a non-regular file or one over 64 KB
        if (text === null) { skip(file); continue }
        const author = oneLine(parse(text).data.author).slice(0, 200) || basename(f, '.md')
        list.push({ author, rel: relative(root, file), text })
      }
      out.folders.push({ kind, id, rel: relative(root, folder) })
      if (list.length) (kind === 'rule' ? out.rules : out.decisions).set(id, list)
    }
  }
  return out
}

/**
 * Sets `confirmed` (the authors of their confirmation files) on every rule and decision. Returns what it loaded.
 * @param {string} root @param {Item[]} rules @param {Item[]} decisions @param {Confirmations} [conf]
 */
export function attachConfirmations(root, rules, decisions, conf = loadConfirmations(root)) {
  for (const r of rules) r.confirmed = (conf.rules.get(confirmationKey(r, 'rule')) || []).map((c) => c.author)
  for (const d of decisions) d.confirmed = (conf.decisions.get(confirmationKey(d, 'decision')) || []).map((c) => c.author)
  return conf
}

/** The developers whose agents learned an item: its `authors`, then the authors of its confirmations. @param {Item} item */
export const authorsOf = (item) => [...new Set([...asList(item.data.authors), ...(item.confirmed || [])])]

/**
 * How many developers' agents learned an item: its own `seen` (else the number of its `authors`, at least 1), plus one
 * for each confirmation by an author it does not list yet. A rule file written before confirmations existed, with
 * `seen` and `authors` raised by hand, keeps its count.
 * @param {Item} item
 */
export function seenOf(item) {
  const listed = asList(item.data.authors)
  const n = Number(item.data.seen)
  const own = Number.isInteger(n) && n >= 1 ? n : Math.max(1, listed.length)
  return own + new Set((item.confirmed || []).filter((a) => !listed.includes(a))).size
}

/**
 * Where `author`'s confirmation of an item goes: confirmations/<rules|decisions>/<key>/<author-slug>.md, with a -2, -3...
 * suffix when another author's file already has that name.
 * @param {string} root @param {'rule'|'decision'} kind @param {Item} item @param {string} author @returns {string} absolute path
 */
export function confirmationFile(root, kind, item, author) {
  const dir = join(confirmationsDir(root), kind === 'decision' ? 'decisions' : 'rules', confirmationKey(item, kind))
  const slug = authorSlug(author)
  let file = join(dir, `${slug}.md`)
  for (let i = 2; lstat(file); i++) file = join(dir, `${slug}-${i}.md`)
  return file
}

/** Writes a confirmation file: only the author's name and today's date. @param {string} root @param {string} file @param {string} author */
export const writeConfirmation = (root, file, author) => writeFileAtomic(file, stringify({ author, date: today() }), undefined, root)

/**
 * Deletes an item's confirmations folder (when its rule is deleted). Nothing is deleted through a symlink.
 * @param {string} root @param {'rule'|'decision'} kind @param {Item} item
 */
export function removeConfirmations(root, kind, item) {
  const dir = join(confirmationsDir(root), kind === 'decision' ? 'decisions' : 'rules', confirmationKey(item, kind))
  if (!linkOnPath(root, dir) && lstat(dir)?.isDirectory()) rmSync(dir, { recursive: true, force: true })
}

// --- decision numbers --------------------------------------------------------------------------------------------
//
// Two pull requests open at the same time can each add the next decision number. Both merge cleanly, and the base
// branch then has two decisions with one number. `compile --pr` (the CI job after a merge) renumbers the one that
// reached the base branch later, in its pull request with the regenerated files (see git.regeneratePr).

/**
 * Decisions that share a four-digit id: one group per shared id (each with two or more decisions), in id order.
 * @param {string} root @returns {Item[][]}
 */
export function decisionClashes(root) {
  /** @type {Map<string, Item[]>} */
  const byId = new Map()
  for (const d of loadDecisions(root)) {
    const id = decisionId(d)
    if (id) byId.set(id, [...(byId.get(id) || []), d])
  }
  return [...byId].filter(([, g]) => g.length > 1).sort(([a], [b]) => a.localeCompare(b)).map(([, g]) => g)
}

/** An `id:` line whose value is a four-digit number, bare or quoted; the rest of the line (a comment) is kept. */
const ID_LINE = /^id:[ \t]*(["']?)\d{4}\1/

/**
 * `text` with the value of its front matter's `id:` line set to `"<id>"`; every other byte stays, a trailing comment
 * included. When the key appears twice, the last line is the one `parse` reads, so that one is rewritten. Unchanged when
 * the front matter has no `id:` line.
 * @param {string} text @param {string} id
 */
export function withDecisionId(text, id) {
  const lines = String(text).split('\n')
  if (lines[0].replace(/^\uFEFF/, '').replace(/\r$/, '') !== '---') return text
  let at = -1
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i].replace(/\r$/, '')
    if (line === '---') break
    if (/^id:/.test(line)) at = i
  }
  if (at === -1) return text
  const m = ID_LINE.exec(lines[at])
  const cr = lines[at].endsWith('\r') ? '\r' : ''
  lines[at] = m ? `id: "${id}"${lines[at].slice(m[0].length)}` : `id: "${id}"${cr}`
  return lines.join('\n')
}

/**
 * @typedef {{ id: string, newId: string, from: string, to: string, tie: boolean }} Renumbered `tie`: `age` could not
 *   tell which decision arrived first, so the date or the file name decided
 */

/** Plain code-point order (not locale order), so every machine sorts the same. @param {string} a @param {string} b */
const byCode = (a, b) => (a < b ? -1 : a > b ? 1 : 0)

/**
 * Gives each decision that shares its number with one that arrived earlier the next free number: its file is renamed
 * (the number at the start of the name replaced) and its `id` value rewritten, nothing else. In each group the decision
 * that arrived first keeps the number; the others get the next free numbers in the order they arrived. `age(rel)` says
 * how long ago a file arrived (larger is earlier); ties go to the older `date` (a decision without one counts as the
 * newest), then to the file name.
 * @param {string} root @param {Item[][]} groups from decisionClashes @param {(rel: string) => number} age
 * @returns {Renumbered[]} paths relative to root
 */
export function renumberDecisions(root, groups, age) {
  const all = loadDecisions(root)
  let next = Math.max(0, ...all.map((d) => Number(decisionId(d) || 0))) + 1
  /** @param {Item} d */
  const date = (d) => (isDate(d.data.date) ? String(d.data.date) : '9999-99-99')
  /** @type {Renumbered[]} */
  const out = []
  for (const group of groups) {
    const order = [...group].sort((a, b) => (age(b.rel) - age(a.rel)) || byCode(date(a), date(b)) || byCode(a.rel, b.rel))
    const keeps = age(order[0].rel)
    for (const d of order.slice(1)) {
      const text = readCapped(d.file)
      if (text === null) continue
      const id = decisionId(d)
      const name = basename(d.file)
      let to = ''
      let newId = ''
      do {
        if (next > 9999) return out
        newId = String(next++).padStart(4, '0')
        to = join(dirname(d.file), name.startsWith(id) ? newId + name.slice(id.length) : `${newId}-${slugify(String(d.data.title ?? ''))}.md`)
      } while (lstat(to))
      writeFileAtomic(to, withDecisionId(text, newId), undefined, root)
      rmSync(d.file, { force: true })
      out.push({ id, newId, from: d.rel, to: relative(root, to), tie: !(age(d.rel) < keeps) })
    }
  }
  return out
}
