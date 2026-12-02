// agentlore capture [--auto] [--source <id>] [--transcript <path>] [--json]
// Collects local learnings from the configured sources into the private inbox. See SPEC.md "Sources (capture)".
// Silent and never throws with --auto (it runs in the background after every Claude Code session).
import { userInfo } from 'node:os'
import { listCandidates, addCandidate, loadState, saveState } from '../inbox.js'
import { decisionSummary, loadDecisions, loadRules } from '../model.js'
import { scrub } from '../scrub.js'
import { fingerprint, nowIso, run as exec } from '../util.js'
import { jaccard, looksPersonal, oneLine, wordSet } from '../sources/common.js'
import * as claudeMemory from '../sources/claude-memory.js'
import * as claudeLocal from '../sources/claude-local.js'
import * as codex from '../sources/codex.js'
import * as cursorLocal from '../sources/cursor-local.js'
import * as transcript from '../sources/transcript.js'

/** @type {Record<string, { collect: (root: string, config: any, state: any, opts?: any) => Promise<import('../sources/common.js').SourceResult> }>} */
export const SOURCES = {
  'claude-memory': claudeMemory,
  'claude-local': claudeLocal,
  codex,
  'cursor-local': cursorLocal,
  transcript,
}

export const MAX_CHARS = 600
export const MAX_REDACTED_SHARE = 0.3
export const SIMILAR = 0.8
const MAX_TRANSCRIPT_HASHES = 100

const DECISION = [
  /\b(?:we|the team|team)\s+(?:have\s+|had\s+)?(?:decided|chose|chosen|agreed|settled on|went with|opted|standardi[sz]ed on)\b/i,
  /\b(?:architectural|architecture)\s+(?:decision|choice)\b/i,
  /\bADR(?:[- ]?\d+)?\b|\bdecision record\b/,
  /\b(?:always|must|should|only)\s+go(?:es)?\s+through\s+(?:the\s+)?[\w./-]+\s+(?:service|layer|module|gateway|api|package|adapter|repository|facade|queue|bus)\b/i,
  /\b(?:all|every)\s+[\w -]{1,40}?\s+(?:must\s+|should\s+)?go(?:es)?\s+through\b/i,
  /\bsingle source of truth\b/i,
]

/** `decision` when the text reads like an architectural choice, else `rule`. @param {string} text @returns {'rule'|'decision'} */
export const classify = (text) => (DECISION.some((re) => re.test(text)) ? 'decision' : 'rule')

/** Share of words that the scrubber replaced. @param {string} text */
export function redactedShare(text) {
  const words = String(text ?? '').split(/\s+/).filter(Boolean)
  if (!words.length) return 0
  return words.filter((w) => /\[(?:redacted|email)\]/.test(w)).length / words.length
}

/** git user.name, else the OS user name. @param {string} root */
export function gitAuthor(root) {
  const name = exec('git', ['config', 'user.name'], { cwd: root, timeout: 5000 }).stdout.trim()
  if (name) return name
  try { return userInfo().username || 'unknown' } catch { return process.env.USER || process.env.USERNAME || 'unknown' }
}

/**
 * Everything a new candidate is compared with: team rules and decisions, the inbox, and already promoted items.
 * @param {string} root @param {{ promoted?: string[] }} state
 */
function knownLearnings(root, state) {
  const fps = new Set(state.promoted || [])
  /** @type {Set<string>[]} */
  const sets = []
  const add = (/** @type {string} */ fp, /** @type {string} */ text) => { fps.add(fp); sets.push(wordSet(text)) }
  try {
    for (const r of loadRules(root)) { const t = String(r.data.title ?? r.id); add(fingerprint(t, r.body), `${t} ${r.body}`) }
  } catch {}
  try {
    for (const d of loadDecisions(root)) {
      const t = String(d.data.title ?? '')
      add(fingerprint(t, d.body), `${t} ${d.body}`)
      const s = decisionSummary(d)
      add(fingerprint(t, s), `${t} ${s}`)
    }
  } catch {}
  for (const c of listCandidates(root)) add(c.fingerprint, `${c.title} ${c.body}`)
  return {
    add,
    /** @param {string} fp @param {string} text */
    has(fp, text) {
      if (fps.has(fp)) return true
      const w = wordSet(text)
      return sets.some((s) => jaccard(w, s) >= SIMILAR)
    },
  }
}

/**
 * @typedef {{ auto?: boolean, source?: string, transcript?: string, force?: boolean }} CaptureOpts
 * @typedef {{ captured: number, duplicates: number, dropped: { empty: number, tooLong: number, redacted: number, personal: number },
 *   sources: Record<string, { candidates: number, files: number, unchanged: number, skipped?: string, error?: string }>,
 *   items: Array<{ fingerprint: string, kind: string, title: string, tool: string, source: string }> }} CaptureResult
 */

/** Source ids to run. @param {any} config @param {CaptureOpts} opts @returns {string[]} */
export function selectSources(config, opts) {
  if (opts.source) return SOURCES[opts.source] ? [opts.source] : []
  const ids = (Array.isArray(config?.capture?.sources) ? config.capture.sources : []).filter((/** @type {string} */ s) => SOURCES[s])
  if (config?.capture?.transcripts && opts.transcript && !ids.includes('transcript')) ids.push('transcript')
  return ids
}

/** Keeps only the newest transcript hashes (one per session would grow forever). @param {Record<string,string>} hashes */
function pruneHashes(hashes) {
  const keys = Object.keys(hashes).filter((k) => k.startsWith('transcript:'))
  for (const k of keys.slice(0, Math.max(0, keys.length - MAX_TRANSCRIPT_HASHES))) delete hashes[k]
  return hashes
}

/**
 * Runs the sources, scrubs, filters and dedupes, adds new candidates to the inbox and records source hashes.
 * @param {string} root @param {any} config @param {CaptureOpts} [opts] @returns {Promise<CaptureResult>}
 */
export async function capture(root, config, opts = {}) {
  /** @type {CaptureResult} */
  const result = { captured: 0, duplicates: 0, dropped: { empty: 0, tooLong: 0, redacted: 0, personal: 0 }, sources: {}, items: [] }
  if (!root || (opts.auto && process.env.AGENTLORE_NESTED)) return result
  const state = loadState(root)
  /** @type {Array<import('../sources/common.js').RawCandidate>} */
  const raw = []
  /** @type {Record<string,string>} */
  const hashes = {}
  for (const id of selectSources(config, opts)) {
    try {
      const r = await SOURCES[id].collect(root, config, state, opts)
      raw.push(...r.candidates)
      Object.assign(hashes, r.hashes)
      result.sources[id] = { candidates: r.candidates.length, files: r.files ?? 0, unchanged: r.unchanged ?? 0, ...(r.skipped ? { skipped: r.skipped } : {}) }
    } catch (e) {
      result.sources[id] = { candidates: 0, files: 0, unchanged: 0, error: e instanceof Error ? e.message : String(e) }
    }
  }

  if (raw.length) {
    const known = knownLearnings(root, state)
    const author = gitAuthor(root)
    for (const c of raw) {
      if (looksPersonal(`${c.title} ${c.body}`)) { result.dropped.personal++; continue }
      const t = scrub(oneLine(c.title))
      const b = scrub(oneLine(c.body))
      const title = t.text.trim()
      const body = b.text.trim()
      const all = `${title} ${body}`.trim()
      if (!title || !/[\p{L}\p{N}]/u.test(all.replace(/\[(?:redacted|email)\]/g, ''))) { result.dropped.empty++; continue }
      if (all.length > MAX_CHARS) { result.dropped.tooLong++; continue }
      if (redactedShare(all) > MAX_REDACTED_SHARE) { result.dropped.redacted++; continue }
      const fp = fingerprint(title, body)
      if (known.has(fp, all)) { result.duplicates++; continue }
      /** @type {import('../inbox.js').Candidate} */
      const cand = {
        fingerprint: fp,
        kind: classify(all),
        title,
        body,
        scope: Array.isArray(c.scope) && c.scope.length ? c.scope : ['**'],
        author,
        origin: c.origin,
        capturedAt: nowIso(),
        redactions: t.redactions + b.redactions,
      }
      if (!addCandidate(root, cand)) { result.duplicates++; continue }
      known.add(fp, all)
      result.captured++
      result.items.push({ fingerprint: fp, kind: cand.kind, title, tool: c.origin.tool, source: c.origin.source })
    }
  }

  const fresh = loadState(root)
  fresh.lastCapture = nowIso()
  fresh.sourceHashes = pruneHashes({ ...(fresh.sourceHashes || {}), ...hashes })
  saveState(root, fresh)
  return result
}

/** @param {number} n @param {string} word */
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`

/** @param {string[]} args @param {any} ctx @returns {Promise<number>} */
export async function run(args, ctx) {
  const flags = ctx.flags || {}
  const opts = {
    auto: Boolean(flags.auto),
    source: typeof flags.source === 'string' ? flags.source : undefined,
    transcript: typeof flags.transcript === 'string' ? flags.transcript : undefined,
  }
  if (opts.auto) {
    try { await capture(ctx.root, ctx.config, opts) } catch {}
    return 0
  }
  if (flags.source !== undefined && !(typeof flags.source === 'string' && SOURCES[flags.source])) {
    ctx.err(`agentlore capture: unknown source "${flags.source === true ? '' : flags.source}"; use one of ${Object.keys(SOURCES).join(', ')}`)
    return 2
  }
  const r = await capture(ctx.root, ctx.config, opts)
  if (ctx.json) { ctx.emit(r); return 0 }
  ctx.out(`captured ${plural(r.captured, 'new learning')} (${r.duplicates} already in team context)`)
  for (const [id, s] of Object.entries(r.sources)) if (s.error) ctx.err(`agentlore capture: ${id} failed: ${s.error}`)
  return 0
}
