// agentlore drift [--json]: what the local agent actually loads versus the team's context. Reports generated files
// out of date with .agentlore/, local instruction files that contradict a team rule, local learnings not yet shared,
// and team rules that are expired or stale. See SPEC.md "Drift" and docs/drift.md.
//
// conflictsForSession(root, config) is the fast path for the SessionStart hook: no git, no compile, no state
// dir, never throws, at most 3 short strings.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { BEGIN, END, NOTE, compile } from '../compile.js'
import { listCandidates, loadState } from '../inbox.js'
import { isActiveRule, loadRules } from '../model.js'
import { claudeDir, claudeMemoryDir, ctxDir, tildify } from '../paths.js'
import { scrub } from '../scrub.js'
import { today } from '../util.js'
import { contradiction, ruleText, statements } from '../checks/conflict.js'
import { isExpired } from '../checks/expired.js'
import { liveDocs, loadDocs, plural } from '../checks/index.js'
import { staleRefs } from '../checks/stale.js'

export const EXCERPT_CHARS = 60
const MAX_BYTES = 256 * 1024

/**
 * @typedef {{ label: string, kind: 'claude-local'|'claude-user'|'cursor-local'|'claude-memory', text: string }} LocalSource
 * @typedef {{ source: string, kind: string, line: number, excerpt: string, rule: string, ruleFile: string, ruleTitle: string, terms: string[] }} Conflict
 */

/** @param {string} file */
function readSmall(file) {
  try {
    const st = statSync(file)
    if (!st.isFile() || st.size > MAX_BYTES) return ''
    return readFileSync(file, 'utf8')
  } catch { return '' }
}

/** @param {string} dir */
function list(dir) {
  try { return readdirSync(dir).sort() } catch { return [] }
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
        const d = opts.keepDescription && lines[i].match(/^description:\s*(.*)$/)
        lines[i] = d ? d[1].replace(/^["']|["']$/g, '') : ''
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
    if (/^\s*#/.test(l) || /\]\([^)]*\.md\)/.test(l)) lines[i] = ''
  }
  return lines.join('\n')
}

/**
 * Local instruction files the developer's agents load that are not owned by agentlore.
 * @param {string} root
 * @returns {LocalSource[]}
 */
export function localSources(root) {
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
    if (!/\.mdc?$/.test(f) || /^agentlore(?:-.*)?\.mdc$/.test(f) || f === 'agentlore.md') continue
    const text = readSmall(join(cursorDir, f))
    if (!text || text.includes(NOTE)) continue
    out.push({ label: `.cursor/rules/${f}`, kind: 'cursor-local', text: proseOnly(text) })
  }

  const memDir = claudeMemoryDir(root)
  for (const f of list(memDir)) {
    if (!f.endsWith('.md')) continue
    const text = readSmall(join(memDir, f))
    if (text) out.push({ label: `memory/${f}`, kind: 'claude-memory', text: proseOnly(text, { keepDescription: true }) })
  }
  return out
}

/** Single-line, scrubbed, at most 60 characters. @param {string} s */
export function excerpt(s) {
  const t = scrub(String(s ?? '').replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '').replace(/\s+/g, ' ').trim()).text
  return t.length > EXCERPT_CHARS ? t.slice(0, EXCERPT_CHARS - 1) + '…' : t
}

/**
 * Local statements that contradict an active team rule. One entry per (source line, rule).
 * @param {string} root @param {string} [on] @param {LocalSource[]} [sources]
 * @returns {Conflict[]}
 */
export function localConflicts(root, on = today(), sources = localSources(root)) {
  const rules = loadRules(root).filter((r) => isActiveRule(r, on)).map((r) => ({ r, st: statements(ruleText(r)) }))
  if (!rules.length) return []
  /** @type {Conflict[]} */
  const out = []
  const seen = new Set()
  for (const src of sources) {
    const lines = src.text.split('\n')
    for (const s of statements(src.text)) {
      for (const { r, st } of rules) {
        const key = `${src.label}:${s.line}:${r.id}`
        if (seen.has(key)) continue
        const c = contradiction([s], st)
        if (!c) continue
        seen.add(key)
        out.push({
          source: src.label, kind: src.kind, line: s.line, excerpt: excerpt(lines[s.line - 1]),
          rule: r.id, ruleFile: r.rel, ruleTitle: excerpt(String(r.data.title ?? r.id)), terms: c.shared,
        })
      }
    }
  }
  return out
}

/**
 * For the SessionStart hook: at most 3 short strings, one per local line that contradicts a team rule.
 * Never throws; returns [] on any problem.
 * @param {string} root @param {any} [config]
 * @returns {string[]}
 */
export function conflictsForSession(root, config) {
  try {
    if (!root) return []
    return localConflicts(root).slice(0, 3).map((c) =>
      `${c.source}:${c.line} "${c.excerpt}" contradicts team rule "${c.ruleTitle}" (${c.ruleFile})`)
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
  const ok = !outOfDate.length && !conflicts.length && !expired.length && !stale.length
  return { ok, outOfDate, conflicts, inbox: { pending, inPr, openPr }, expired, stale, sources: sources.map((s) => s.label) }
}

/** @param {string[]} args @param {any} ctx @returns {Promise<number>} */
export async function run(args, ctx) {
  if (!existsSync(ctxDir(ctx.root))) {
    ctx.err('agentlore drift: no .agentlore/ in this repository; run agentlore init first')
    return 2
  }
  const r = drift(ctx.root, ctx.config)
  if (ctx.json) { ctx.emit(r); return r.ok ? 0 : 1 }

  const parts = []
  if (r.conflicts.length) parts.push(plural(r.conflicts.length, 'conflict'))
  if (r.outOfDate.length) parts.push(`${plural(r.outOfDate.length, 'file')} out of date`)
  if (r.expired.length) parts.push(`${r.expired.length} expired`)
  if (r.stale.length) parts.push(plural(r.stale.length, 'stale ref'))
  if (r.inbox.pending) parts.push(plural(r.inbox.pending, 'unshared learning'))
  if (!parts.length) {
    ctx.out(`agentlore drift: in sync (${plural(r.sources.length, 'local source')} checked)`)
    return 0
  }
  ctx.out(`agentlore drift: ${parts.join(', ')}`)
  const row = (/** @type {string} */ k, /** @type {string} */ v) => ctx.out(`${k.padEnd(11)}  ${v}`)
  if (r.outOfDate.length) row('out of date', `${r.outOfDate.join(', ')}: run agentlore compile`)
  for (const c of r.conflicts.slice(0, 10)) row('conflict', `${c.source}:${c.line} "${c.excerpt}" vs team rule ${c.rule}`)
  if (r.conflicts.length > 10) row('conflict', `and ${r.conflicts.length - 10} more (--json for all)`)
  if (r.inbox.pending) row('inbox', `${plural(r.inbox.pending, 'local learning')} not shared yet; the next promote opens a PR`)
  if (r.inbox.inPr) row('inbox', `${r.inbox.inPr} waiting for review${r.inbox.openPr ? ` in ${r.inbox.openPr}` : ''}`)
  if (r.expired.length) row('expired', r.expired.map((e) => e.rule).join(', '))
  for (const s of r.stale.slice(0, 5)) row('stale-ref', `${s.id}: refs "${s.ref}" ${s.reason}`)
  if (r.stale.length > 5) row('stale-ref', `and ${r.stale.length - 5} more (--json for all)`)
  return r.ok ? 0 : 1
}
