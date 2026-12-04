// agentlore capture [--auto] [--source <id>] [--transcript <path>] [--json]
// Collects local learnings from the configured sources into the private inbox. See SPEC.md "Sources (capture)".
// Silent and never throws with --auto (it runs in the background after every Claude Code session).
import { userInfo } from 'node:os'
import { cleanScope } from '../compile.js'
import { listCandidates, addCandidate, loadState, saveState } from '../inbox.js'
import { attachConfirmations, authorsOf, decisionSummary, loadDecisions, loadRules } from '../model.js'
import { scrub } from '../scrub.js'
import { SIMILAR, closeTitleKeys, fingerprint, nowIso, run as exec, titleKey } from '../util.js'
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
/** How many captured titles the command prints. */
export const MAX_LISTED = 5
const MAX_TRANSCRIPT_HASHES = 100
/** The scrubber's placeholders. A candidate holding one was about a secret or an address, whoever replaced it. */
const SCRUBBED = /\[(?:redacted|email)\]/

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

/** git user.name, else the OS user name. @param {string} root */
export function gitAuthor(root) {
  const name = exec('git', ['config', 'user.name'], { cwd: root, timeout: 5000 }).stdout.trim()
  if (name) return name
  try { return userInfo().username || 'unknown' } catch { return process.env.USER || process.env.USERNAME || 'unknown' }
}

/**
 * @typedef {'team'|'inbox'|'batch'} Where
 * @typedef {{ fp: string, words: Set<string>, title: ReturnType<typeof titleKey>, where: Where, id?: string, authors?: string[] }} Known
 */

/**
 * Everything a new candidate is compared with: team rules and decisions, the inbox, already promoted items, and the
 * candidates added earlier in this run. A candidate is the same learning as one of them when it has the same
 * fingerprint, a word-set similarity of at least SIMILAR on title + body, or a near-identical title (closeTitleKeys).
 *
 * A team rule or decision that does not list `author` yet (in its `authors` or a confirmation file) is not a reason
 * to drop the candidate: promote adds the author's confirmation file, which raises the rule's `seen` ("a second
 * developer's agent learned it too"). Such a match is returned as `confirms`, and the candidate is kept.
 * @param {string} root @param {{ promoted?: string[] }} state @param {string} author
 */
function knownLearnings(root, state, author) {
  const promoted = new Set(state.promoted || [])
  /** @type {Known[]} */
  const known = []
  /** @param {Where} where @param {string} fp @param {string} title @param {string} body @param {Partial<Known>} [extra] */
  const add = (where, fp, title, body, extra = {}) => known.push({ fp, words: wordSet(`${title} ${body}`), title: titleKey(title), where, ...extra })
  /** @type {import('../model.js').Item[]} */
  let rules = []
  /** @type {import('../model.js').Item[]} */
  let decisions = []
  try { rules = loadRules(root) } catch {}
  try { decisions = loadDecisions(root) } catch {}
  // The authors of a rule include those of its confirmation files (.agentlore/confirmations/).
  try { attachConfirmations(root, rules, decisions) } catch {}
  for (const r of rules) {
    const t = String(r.data.title ?? r.id)
    add('team', fingerprint(t, r.body), t, r.body, { id: r.id, authors: authorsOf(r) })
  }
  for (const d of decisions) {
    const t = String(d.data.title ?? '')
    const extra = { id: String(d.data.id ?? d.id), authors: authorsOf(d) }
    add('team', fingerprint(t, d.body), t, d.body, extra)
    const s = decisionSummary(d)
    add('team', fingerprint(t, s), t, s, extra)
  }
  for (const c of listCandidates(root)) add('inbox', c.fingerprint, String(c.title ?? ''), String(c.body ?? ''))
  return {
    /** @param {string} fp @param {string} title @param {string} body */
    add: (fp, title, body) => add('batch', fp, title, body),
    /**
     * Where the learning is known already ('' when it is new), and the team item it confirms, if any.
     * @param {string} fp @param {string} title @param {string} body @returns {{ where: Where | '', confirms?: string }}
     */
    find(fp, title, body) {
      if (promoted.has(fp)) return { where: 'team' }
      const words = wordSet(`${title} ${body}`)
      const tk = titleKey(title)
      /** @type {string|undefined} */
      let confirms
      for (const k of known) {
        if (k.fp !== fp && jaccard(words, k.words) < SIMILAR && !closeTitleKeys(tk, k.title)) continue
        if (k.where === 'team' && !k.authors?.includes(author)) { confirms ??= k.id; continue }
        return { where: k.where }
      }
      return { where: '', confirms }
    },
  }
}

/**
 * @typedef {{ auto?: boolean, source?: string, transcript?: string, force?: boolean }} CaptureOpts
 * @typedef {{ captured: number, duplicates: number, duplicateOf: Record<Where, number>,
 *   dropped: { empty: number, tooLong: number, redacted: number, personal: number },
 *   sources: Record<string, { candidates: number, files: number, unchanged: number, skipped?: string, error?: string }>,
 *   items: Array<{ fingerprint: string, kind: string, title: string, tool: string, source: string, confirms?: string }> }} CaptureResult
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
  const result = {
    captured: 0, duplicates: 0, duplicateOf: { team: 0, inbox: 0, batch: 0 },
    dropped: { empty: 0, tooLong: 0, redacted: 0, personal: 0 }, sources: {}, items: [],
  }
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
    const author = gitAuthor(root)
    const known = knownLearnings(root, state, author)
    /** @param {Where} where */
    const duplicate = (where) => { result.duplicates++; result.duplicateOf[where]++ }
    for (const c of raw) {
      if (looksPersonal(`${c.title} ${c.body}`)) { result.dropped.personal++; continue }
      const t = scrub(oneLine(c.title))
      const b = scrub(oneLine(c.body))
      const title = t.text.trim()
      const body = b.text.trim()
      const all = `${title} ${body}`.trim()
      if (all.length > MAX_CHARS) { result.dropped.tooLong++; continue }
      // The scrubber hit a secret or an email (home paths become ~ and do not count). A placeholder in a team rule
      // still tells the team that a key or an address was there, and the rule rarely reads well without it, so the
      // whole candidate stays on this machine. A placeholder already in the source text counts the same way.
      if (t.redactions + b.redactions > 0 || SCRUBBED.test(all)) { result.dropped.redacted++; continue }
      if (!title || !/[\p{L}\p{N}]/u.test(all)) { result.dropped.empty++; continue }
      const fp = fingerprint(title, body)
      const seen = known.find(fp, title, body)
      if (seen.where) { duplicate(seen.where); continue }
      /** @type {import('../inbox.js').Candidate} */
      const cand = {
        fingerprint: fp,
        kind: classify(all),
        title,
        body,
        scope: cleanScope(c.scope), // plain globs only, as lint requires; ["**"] when none is left
        author,
        origin: c.origin,
        capturedAt: nowIso(),
        redactions: t.redactions + b.redactions,
      }
      if (!addCandidate(root, cand)) { duplicate('inbox'); continue }
      known.add(fp, title, body)
      result.captured++
      result.items.push({ fingerprint: fp, kind: cand.kind, title, tool: c.origin.tool, source: c.origin.source, ...(seen.confirms ? { confirms: seen.confirms } : {}) })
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

/**
 * What `capture` prints: the count with what was skipped as known, up to MAX_LISTED titles, and the candidates
 * dropped because they held a secret. Duplicates within this run are "duplicates"; only matches with the team's
 * rules, decisions and promoted learnings are "already in team context".
 * @param {CaptureResult} r @returns {string[]}
 */
export function summaryLines(r) {
  const known = [
    r.duplicateOf.team ? `${r.duplicateOf.team} already in team context` : '',
    r.duplicateOf.inbox ? `${r.duplicateOf.inbox} already in your inbox` : '',
    r.duplicateOf.batch ? plural(r.duplicateOf.batch, 'duplicate') : '',
  ].filter(Boolean)
  const lines = [`captured ${plural(r.captured, 'new learning')}${known.length ? ` (${known.join(', ')})` : ''}`]
  for (const i of r.items.slice(0, MAX_LISTED)) {
    lines.push(`  ${i.title}${i.kind === 'decision' ? ' (decision)' : ''}${i.confirms ? ` (confirms ${i.confirms})` : ''}`)
  }
  if (r.items.length > MAX_LISTED) lines.push(`  ... and ${r.items.length - MAX_LISTED} more`)
  if (r.dropped.redacted) lines.push(`${r.dropped.redacted} skipped: contained a secret`)
  return lines
}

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
  for (const line of summaryLines(r)) ctx.out(line)
  for (const [id, s] of Object.entries(r.sources)) if (s.error) ctx.err(`agentlore capture: ${id} failed: ${s.error}`)
  return 0
}
