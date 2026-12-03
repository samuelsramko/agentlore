// agentlore drift [--json]: what the local agent actually loads versus the team's context. Reports generated files
// out of date with .agentlore/ (those the workflow regenerates after a merge do not fail), local instruction files
// that contradict a team rule, local learnings not yet shared, and team rules that are expired or stale. See SPEC.md
// "Drift" and docs/drift.md.
//
// conflictsForSession(root, config) is the fast path for the SessionStart hook: no git, no compile, no state
// dir, never throws, at most 3 short strings, a time budget of 700 ms. Local files are untrusted (a tracked
// .cursor/rules file comes from anyone's pull request), so reads are capped and nothing from them, not even a file
// name, reaches the agent's context: only a fixed description of the source and the title of a team rule that
// passes the injection check.
import { closeSync, existsSync, lstatSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { BEGIN, END, NOTE, compile, extractBlock, findBlock, inline, isBlockFile } from '../compile.js'
import { showFile } from '../git.js'
import { listCandidates, loadState } from '../inbox.js'
import { isActiveRule, loadRules } from '../model.js'
import { claudeDir, claudeMemoryDir, ctxDir, tildify } from '../paths.js'
import { scrub } from '../scrub.js'
import { today } from '../util.js'
import { contradiction, ruleText, statements } from '../checks/conflict.js'
import { isExpired } from '../checks/expired.js'
import { liveDocs, loadDocs, plural } from '../checks/index.js'
import { checkInjection, scanInjection } from '../checks/injection.js'
import { staleRefs } from '../checks/stale.js'

export const EXCERPT_CHARS = 60
/** Bytes read from one local file, and from all of them together. */
export const MAX_FILE_BYTES = 64 * 1024
export const MAX_TOTAL_BYTES = 512 * 1024
/** Time budget of conflictsForSession, in milliseconds. */
export const SESSION_BUDGET_MS = 700

/**
 * @typedef {{ label: string, kind: 'claude-local'|'claude-user'|'cursor-local'|'claude-memory', text: string }} LocalSource
 * @typedef {{ source: string, kind: string, line: number, excerpt: string, rule: string, ruleFile: string, ruleTitle: string, terms: string[] }} Conflict
 */

/**
 * At most `max` bytes of a regular file ('' on any problem). When the file is longer, the cut-off last line is
 * dropped.
 * @param {string} file @param {number} [max]
 */
export function readCapped(file, max = MAX_FILE_BYTES) {
  /** @type {number|undefined} */
  let fd
  try {
    const st = statSync(file)
    if (!st.isFile() || max <= 0) return ''
    const n = Math.min(st.size, max)
    const buf = Buffer.alloc(n)
    fd = openSync(file, 'r')
    let got = 0
    while (got < n) {
      const r = readSync(fd, buf, got, n - got, got)
      if (!r) break
      got += r
    }
    const text = buf.subarray(0, got).toString('utf8')
    if (st.size <= got) return text
    const nl = text.lastIndexOf('\n')
    return nl === -1 ? '' : text.slice(0, nl + 1)
  } catch {
    return ''
  } finally {
    if (fd !== undefined) try { closeSync(fd) } catch {}
  }
}

/** @param {string} dir */
function list(dir) {
  try { return readdirSync(dir).sort() } catch { return [] }
}

/** Whether a line links to a markdown file ("[notes](notes.md)"), in one pass over the line. @param {string} l */
function linksMarkdown(l) {
  for (let i = l.indexOf(']('); i !== -1;) {
    const close = l.indexOf(')', i + 2)
    if (close === -1) return false
    if (close - 3 >= i + 2 && l.slice(close - 3, close) === '.md') return true
    // Every "](" before this ")" ends at the same ")", so the next candidate starts after it.
    i = l.indexOf('](', close + 1)
  }
  return false
}

/** A lone CR or U+2028/2029 left in a line after splitting on \n: `.` does not match them. */
const LINE_BREAK = /[\r\u2028\u2029]/

/**
 * The value of a front matter line `description: <value>`, or null for any other line. Same result as
 * `/^description:\s*(.*)$/`, without its quadratic backtracking: that regex gives back the whitespace run one
 * character at a time when a line break follows it, so 100 KB of spaces took seconds. Here the whitespace is skipped
 * once, and a value that still holds a line break is not a description (as the regex would not match it).
 * @param {string} line
 */
export function descriptionValue(line) {
  if (!line.startsWith('description:')) return null
  let i = 'description:'.length
  while (i < line.length && /\s/.test(line[i])) i++
  const value = line.slice(i)
  return LINE_BREAK.test(value) ? null : value
}

/**
 * Blanks every line an agent would not read as an instruction (front matter, code fences, headings, HTML
 * comments, a agentlore block, links to memory files), keeping line numbers intact.
 * @param {string} text @param {{ keepDescription?: boolean }} [opts]
 */
export function proseOnly(text, opts = {}) {
  const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n')
  let start = 0
  if (lines[0]?.replace(/^﻿/, '') === '---') {
    const close = lines.indexOf('---', 1)
    if (close !== -1) {
      for (let i = 0; i <= close; i++) {
        const d = opts.keepDescription ? descriptionValue(lines[i]) : null
        lines[i] = d !== null ? d.replace(/^["']|["']$/g, '') : ''
      }
      start = close + 1
    }
  }
  let fence = false
  let block = false
  let comment = false
  for (let i = start; i < lines.length; i++) {
    const l = lines[i]
    if (/^\s*(?:```|~~~)/.test(l)) { fence = !fence; lines[i] = ''; continue }
    if (fence) { lines[i] = ''; continue }
    if (l.includes(BEGIN)) block = true
    if (block) { if (l.includes(END)) block = false; lines[i] = ''; continue }
    if (comment) { if (l.includes('-->')) comment = false; lines[i] = ''; continue }
    if (/^\s*<!--/.test(l)) { if (!l.includes('-->')) comment = true; lines[i] = ''; continue }
    if (/^\s*#/.test(l) || linksMarkdown(l)) lines[i] = ''
  }
  return lines.join('\n')
}

/**
 * Local instruction files the developer's agents load that are not owned by agentlore. Reads at most
 * MAX_FILE_BYTES of each file and MAX_TOTAL_BYTES in all, and stops at `deadline` (a `performance.now()` value).
 * @param {string} root @param {{ deadline?: number }} [opts]
 * @returns {LocalSource[]}
 */
export function localSources(root, opts = {}) {
  const deadline = opts.deadline ?? Infinity
  let budget = MAX_TOTAL_BYTES
  /** @param {string} file */
  const readSmall = (file) => {
    if (budget <= 0 || performance.now() > deadline) return ''
    const text = readCapped(file, Math.min(MAX_FILE_BYTES, budget))
    budget -= Buffer.byteLength(text)
    return text
  }
  /** @type {LocalSource[]} */
  const out = []
  const local = readSmall(join(root, 'CLAUDE.local.md'))
  if (local) out.push({ label: 'CLAUDE.local.md', kind: 'claude-local', text: proseOnly(local) })

  const userFile = join(claudeDir(), 'CLAUDE.md')
  const user = readSmall(userFile)
  const userLabel = tildify(userFile).startsWith('~') ? tildify(userFile) : '$CLAUDE_CONFIG_DIR/CLAUDE.md'
  if (user) out.push({ label: userLabel, kind: 'claude-user', text: proseOnly(user) })

  const cursorDir = join(root, '.cursor', 'rules')
  for (const f of list(cursorDir)) {
    if (budget <= 0 || performance.now() > deadline) break
    if (!/\.mdc?$/.test(f) || /^agentlore(?:-.*)?\.mdc$/.test(f) || f === 'agentlore.md') continue
    const text = readSmall(join(cursorDir, f))
    if (!text || text.includes(NOTE)) continue
    out.push({ label: `.cursor/rules/${f}`, kind: 'cursor-local', text: proseOnly(text) })
  }

  const memDir = claudeMemoryDir(root)
  for (const f of list(memDir)) {
    if (budget <= 0 || performance.now() > deadline) break
    if (!f.endsWith('.md')) continue
    const text = readSmall(join(memDir, f))
    if (text) out.push({ label: `memory/${f}`, kind: 'claude-memory', text: proseOnly(text, { keepDescription: true }) })
  }
  return out
}

/** Single-line, scrubbed, at most 60 characters. @param {string} s */
export function excerpt(s) {
  const t = scrub(String(s ?? '').slice(0, 512).replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '').replace(/\s+/g, ' ').trim()).text
  return t.length > EXCERPT_CHARS ? t.slice(0, EXCERPT_CHARS - 1) + '…' : t
}

/**
 * Pairs of (local statement, active team rule) that contradict, one per (source line, rule), until `deadline`.
 * @param {import('../model.js').Item[]} active @param {LocalSource[]} sources @param {number} deadline
 */
function* contradictions(active, sources, deadline) {
  const rules = []
  for (const r of active) {
    if (performance.now() > deadline) return
    rules.push({ r, st: statements(ruleText(r), deadline) })
  }
  const seen = new Set()
  for (const src of sources) {
    if (performance.now() > deadline) return
    for (const s of statements(src.text, deadline)) {
      if (performance.now() > deadline) return
      for (const { r, st } of rules) {
        const key = `${src.label}:${s.line}:${r.id}`
        if (seen.has(key)) continue
        const c = contradiction([s], st)
        if (!c) continue
        seen.add(key)
        yield { src, s, r, c }
      }
    }
  }
}

/**
 * Local statements that contradict an active team rule. One entry per (source line, rule).
 * @param {string} root @param {string} [on] @param {LocalSource[]} [sources] @param {number} [deadline]
 * @returns {Conflict[]}
 */
export function localConflicts(root, on = today(), sources = localSources(root), deadline = Infinity) {
  const active = loadRules(root).filter((r) => isActiveRule(r, on))
  if (!active.length) return []
  /** @type {Conflict[]} */
  const out = []
  /** @type {Map<LocalSource, string[]>} */
  const lines = new Map()
  for (const { src, s, r, c } of contradictions(active, sources, deadline)) {
    if (!lines.has(src)) lines.set(src, src.text.split('\n'))
    out.push({
      source: src.label, kind: src.kind, line: s.line, excerpt: excerpt(/** @type {string[]} */ (lines.get(src))[s.line - 1]),
      rule: r.id, ruleFile: r.rel, ruleTitle: excerpt(String(r.data.title ?? r.id)), terms: c.shared,
    })
  }
  return out
}

/** How a session conflict names its source: fixed words, never a file name or text from the file. */
const SESSION_SOURCE = /** @type {Record<string, string>} */ ({
  'claude-local': 'a line in CLAUDE.local.md',
  'claude-user': 'a line in your user-level CLAUDE.md',
  'cursor-local': 'a local Cursor rule',
  'claude-memory': 'a Claude memory entry',
})

/**
 * The title of a team rule as the session may show it: one clean line of at most 80 characters, or '' when the
 * rule fails the injection check (its file, front matter or compiled line) or the shown title would.
 * @param {import('../model.js').Item} r
 */
function lintedTitle(r) {
  const doc = { ...r, kind: /** @type {const} */ ('rule'), text: readCapped(r.file, MAX_FILE_BYTES), hasFrontMatter: true }
  if (checkInjection([doc]).length) return ''
  const t = inline(r.data.title || r.id)
  const shown = t.length > 80 ? `${t.slice(0, 79)}…` : t
  return shown && !scanInjection(shown).length ? shown : ''
}

/**
 * For the SessionStart hook: at most 3 short strings, one per local source and team rule that contradict, such as
 * 'a local Cursor rule conflicts with team rule "Use pnpm, not npm"'. Stops after `budgetMs` (default 700 ms) with
 * what it has. Never throws; returns [] on any problem.
 * @param {string} root @param {any} [config] @param {{ budgetMs?: number }} [opts]
 * @returns {string[]}
 */
export function conflictsForSession(root, config, opts = {}) {
  try {
    if (!root) return []
    const deadline = performance.now() + (opts.budgetMs ?? SESSION_BUDGET_MS)
    const active = loadRules(root).filter((r) => isActiveRule(r, today()))
    if (!active.length) return []
    const sources = localSources(root, { deadline })
    /** @type {Map<string, string>} */
    const titles = new Map()
    /** @type {string[]} */
    const out = []
    for (const { src, r } of contradictions(active, sources, deadline)) {
      if (!titles.has(r.id)) titles.set(r.id, performance.now() > deadline ? '' : lintedTitle(r))
      const title = titles.get(r.id)
      const msg = `${SESSION_SOURCE[src.kind] || 'a local instruction'} conflicts with team rule "${title}"`
      if (title && !out.includes(msg)) out.push(msg)
      if (out.length >= 3 || performance.now() > deadline) break
    }
    return out
  } catch {
    return []
  }
}

/**
 * Full drift report.
 * @param {string} root @param {any} config @param {{ on?: string }} [opts]
 */
export function drift(root, config, opts = {}) {
  const on = opts.on || today()
  let outOfDate = []
  try { outOfDate = compile(root, config, { check: true }).outOfDate } catch {}
  const sources = localSources(root)
  const conflicts = localConflicts(root, on, sources)
  let pending = 0
  let inPr = 0
  let openPr = ''
  try {
    const state = loadState(root)
    const promoted = new Set(state.promoted || [])
    for (const c of listCandidates(root)) (promoted.has(c.fingerprint) ? inPr++ : pending++)
    openPr = state.openPr || ''
  } catch {}
  const { rules, decisions } = loadDocs(root)
  const expired = rules.filter((r) => isExpired(r, on)).map((r) => ({ rule: r.id, file: r.rel, expires: String(r.data.expires) }))
  const stale = staleRefs(root, liveDocs(rules, decisions, on)).map(({ doc, ref, reason }) => ({ id: doc.id, file: doc.rel, ref, reason }))
  // Right after a merge the generated files are behind .agentlore/ until the workflow's PR with the regenerated files
  // merges. That is the normal state, not drift: such files are reported as `regenerating` and do not fail.
  const regenerating = outOfDate.length && workflowRegenerates(root) ? unchangedSinceHead(root, outOfDate) : []
  const behind = outOfDate.filter((f) => !regenerating.includes(f))
  const ok = !behind.length && !conflicts.length && !expired.length && !stale.length
  return { ok, outOfDate, regenerating, conflicts, inbox: { pending, inPr, openPr }, expired, stale, sources: sources.map((s) => s.label) }
}

/** The workflow init installs. */
const WORKFLOW_FILE = '.github/workflows/agentlore.yml'

/**
 * True when this repo's agentlore workflow regenerates the instruction files after merges (the `compile` job, or the
 * Action in compile mode). @param {string} root
 */
export function workflowRegenerates(root) {
  return /\bcompile --pr\b|\bmode:\s*['"]?compile\b/.test(readCapped(join(root, WORKFLOW_FILE)))
}

/**
 * The files of `files` that are as they are in the last commit (the whole file, or its generated block). They are
 * behind `.agentlore/` only because `.agentlore/` changed (a merge, or an edit not merged yet), so the workflow
 * regenerates them after the merge. A file edited since the commit, or missing from it, is not among them.
 * @param {string} root @param {string[]} files
 */
export function unchangedSinceHead(root, files) {
  return files.filter((rel) => {
    const before = showFile(root, 'HEAD', rel)
    let now = null
    try { if (!lstatSync(join(root, rel)).isSymbolicLink()) now = readFileSync(join(root, rel), 'utf8') } catch {}
    if (before === null || now === null) return false
    return before === now || (isBlockFile(rel) && Boolean(findBlock(before)) === Boolean(findBlock(now)) && extractBlock(before) === extractBlock(now))
  })
}

/** @param {string[]} files */
const itOrThem = (files) => (files.length === 1 ? 'it' : 'them')

/**
 * The row for generated files behind `.agentlore/` only until the workflow's PR with the regenerated files merges.
 * @param {string[]} files
 */
export function regeneratingNote(files) {
  return `${files.join(', ')}: behind .agentlore/ until the agentlore workflow's PR with the regenerated files merges; ` +
    `run agentlore compile to update ${itOrThem(files)} here now`
}

/**
 * The row for generated files that are out of date otherwise: without the workflow nothing regenerates them, and with
 * it, a file that differs from the last commit was changed here (by hand, or by an older compile).
 * @param {string[]} files @param {boolean} workflow
 */
export function outOfDateNote(files, workflow) {
  return workflow
    ? `${files.join(', ')}: differs from .agentlore/ and from the last commit; run agentlore compile`
    : `${files.join(', ')}: behind .agentlore/; run agentlore compile and commit the result`
}

/** @param {string[]} args @param {any} ctx @returns {Promise<number>} */
export async function run(args, ctx) {
  if (!existsSync(ctxDir(ctx.root))) {
    ctx.err('agentlore drift: no .agentlore/ in this repository; run agentlore init first')
    return 2
  }
  const r = drift(ctx.root, ctx.config)
  if (ctx.json) { ctx.emit(r); return r.ok ? 0 : 1 }

  const behind = r.outOfDate.filter((f) => !r.regenerating.includes(f))
  const parts = []
  if (r.conflicts.length) parts.push(plural(r.conflicts.length, 'conflict'))
  if (behind.length) parts.push(`${plural(behind.length, 'file')} out of date`)
  if (r.regenerating.length) parts.push(`${plural(r.regenerating.length, 'file')} to be regenerated after the merge`)
  if (r.expired.length) parts.push(`${r.expired.length} expired`)
  if (r.stale.length) parts.push(plural(r.stale.length, 'stale ref'))
  if (r.inbox.pending) parts.push(plural(r.inbox.pending, 'unshared learning'))
  if (!parts.length) {
    ctx.out(`agentlore drift: in sync (${plural(r.sources.length, 'local source')} checked)`)
    return 0
  }
  ctx.out(`agentlore drift: ${parts.join(', ')}`)
  const row = (/** @type {string} */ k, /** @type {string} */ v) => ctx.out(`${k.padEnd(11)}  ${v}`)
  if (behind.length) row('out of date', outOfDateNote(behind, workflowRegenerates(ctx.root)))
  if (r.regenerating.length) row('after merge', regeneratingNote(r.regenerating))
  for (const c of r.conflicts.slice(0, 10)) row('conflict', `${c.source}:${c.line} "${c.excerpt}" vs team rule ${c.rule}`)
  if (r.conflicts.length > 10) row('conflict', `and ${r.conflicts.length - 10} more (--json for all)`)
  if (r.inbox.pending) row('inbox', `${plural(r.inbox.pending, 'local learning')} not shared yet; the next promote opens a PR`)
  if (r.inbox.inPr) row('inbox', `${r.inbox.inPr} waiting for review${r.inbox.openPr ? ` in ${r.inbox.openPr}` : ''}`)
  if (r.expired.length) row('expired', r.expired.map((e) => e.rule).join(', '))
  for (const s of r.stale.slice(0, 5)) row('stale-ref', `${s.id}: refs "${s.ref}" ${s.reason}`)
  if (r.stale.length > 5) row('stale-ref', `and ${r.stale.length - 5} more (--json for all)`)
  return r.ok ? 0 : 1
}
