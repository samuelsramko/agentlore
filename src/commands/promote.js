// agentlore promote: turns inbox candidates into a branch and a draft PR without touching the user's checkout. See SPEC.md "Promote".
// The branch/worktree/PR machinery lives in src/git.js (withTempWorktree), shared with `prune --pr`.
import { join, relative } from 'node:path'
import { PACKAGE, parseArgs } from '../cli.js'
import { cleanScope, renderedLine } from '../compile.js'
import { DEFAULTS } from '../config.js'
import * as git from '../git.js'
import { acquireLock, listCandidates, loadState, releaseLock, removeCandidates, saveState } from '../inbox.js'
import { asList, attachConfirmations, authorsOf, confirmationFile, loadDecisions, loadRules, nextDecisionNumber, seenOf, writeConfirmation,
  writeDecision, writeRule } from '../model.js'
import { decisionsDir, rulesDir } from '../paths.js'
import { scrub } from '../scrub.js'
import { fingerprint, nowIso, sameLearning, slugify, today } from '../util.js'

/**
 * `text` is the scrubbed body a new item puts in the repository ('' when nothing of the learning's text leaves the
 * machine: a seen +1 only adds the author). `line` is the item as agents read it in the compiled block.
 * @typedef {import('../inbox.js').Candidate} Candidate
 * @typedef {{ fingerprint: string, kind: 'rule'|'decision', action: 'new'|'seen'|'known', id: string, title: string,
 *   file: string, tool: string, source: string, seen?: number, text: string, line: string }} Item
 * @typedef {{ status: 'nothing'|'skipped'|'dry-run'|'known'|'full'|'created'|'updated'|'pushed'|'local'|'error',
 *   reason: string, items: Item[], author: string, base: string, branch: string, prUrl: string, compareUrl: string,
 *   reused: boolean, inPr: number, waiting: number, maxPerPr: number, error: string }} PromoteResult
 * @typedef {{ c: Candidate, seen: number }} Ranked
 */

/** Default for `promote.maxPerPr`: a PR stays reviewable. */
export const MAX_PER_PR = 15
const LEARNING_PATHS = ['.agentlore/rules', '.agentlore/decisions', '.agentlore/confirmations']
/** After a failed run, promote --auto waits this long before trying again (status reports the same wait). */
export const ERROR_BACKOFF_MS = 60 * 60_000

/** @param {any} s */
const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim()
/** @param {number} n */
export const learnings = (n) => `${n} learning${n === 1 ? '' : 's'}`

/** The "## Decision" section of a decision body (or the whole body). @param {string} body */
function decisionText(body) {
  const m = String(body).match(/##\s*Decision\s*\n+([\s\S]*?)(\n##\s|$)/i)
  return (m ? m[1] : String(body)).trim()
}

/** @param {{ data: Record<string, any>, body: string }} item @param {'rule'|'decision'} kind */
const itemText = (item, kind) => ({ title: String(item.data.title ?? ''), body: kind === 'decision' ? decisionText(item.body) : item.body })

/**
 * The same learning: the candidate's fingerprint, or `sameLearning` (word-set similarity >= SIMILAR on title + body,
 * or near-identical titles), the rule capture uses too. @param {{ title: string, body: string }} a @param {Candidate} c
 */
const matches = (a, c) => fingerprint(a.title, a.body) === c.fingerprint || sameLearning(a, c)

/**
 * The team rule or decision a candidate is the same learning as. A candidate whose `confirms` names an item (capture
 * found a team rule this author is not listed on yet) gets that item; otherwise the first match. Either way the
 * author's confirmation file is added (and the rule's `seen` goes up) instead of a second rule being written.
 * @param {Array<{ id: string, data: Record<string, any>, body: string }>} pool @param {'rule'|'decision'} kind @param {Candidate} c
 */
function findMatch(pool, kind, c) {
  const confirms = /** @type {any} */ (c).confirms
  const named = confirms ? pool.find((it) => it.id === String(confirms)) : undefined
  return named || pool.find((it) => matches(itemText(it, kind), c))
}

/**
 * The scope written for a candidate: plain globs only (cleanScope, the rule lint applies), so an inbox entry captured
 * by an older version with a newline or a space in its scope never makes the PR fail lint. @param {Candidate} c
 */
const scopeOf = (c) => cleanScope(c.scope)

/**
 * Promotion order: `seen` across authors first (a learning that confirms an existing rule ranks by that rule's seen + 1),
 * then most recently captured, then shortest body.
 * @param {Ranked[]} entries @returns {Ranked[]}
 */
export function rank(entries) {
  return [...entries].sort((a, b) =>
    b.seen - a.seen ||
    String(b.c.capturedAt ?? '').localeCompare(String(a.c.capturedAt ?? '')) ||
    String(a.c.body ?? '').length - String(b.c.body ?? '').length)
}

/**
 * Splits candidates against the rules and decisions under `dir`: `known` ones already list their author (nothing to
 * promote); `fresh` ones are ranked for promotion.
 * @param {string} dir @param {Candidate[]} candidates @param {string} fallbackAuthor
 * @returns {{ known: Candidate[], fresh: Ranked[] }}
 */
export function rankCandidates(dir, candidates, fallbackAuthor) {
  const rules = loadRules(dir)
  const decisions = loadDecisions(dir)
  attachConfirmations(dir, rules, decisions)
  /** @type {Candidate[]} */
  const known = []
  /** @type {Ranked[]} */
  const fresh = []
  for (const c of candidates) {
    const kind = c.kind === 'decision' ? 'decision' : 'rule'
    const author = oneLine(c.author || fallbackAuthor) || 'unknown'
    const match = findMatch(kind === 'decision' ? decisions : rules, kind, c)
    if (match && authorsOf(match).includes(author)) { known.push(c); continue }
    const seen = match ? seenOf(match) + 1 : (Number(/** @type {any} */ (c).seen) || 1)
    fresh.push({ c, seen })
  }
  return { known, fresh: rank(fresh) }
}

/**
 * Merges candidates into the rules and decisions under `dir`: a match gets the author's confirmation file
 * (`.agentlore/confirmations/<rules|decisions>/<id>/<author>.md`, which raises a rule's `seen` by one); the item's own
 * file is never edited, so two developers confirming the same rule at once never conflict. Anything else becomes a new
 * rule (approved, seen 1) or decision (accepted, next number: merging the PR is the approval, and a reviewer sets
 * `status: proposed` to keep one out). With `write: false` nothing is written.
 * @param {string} dir @param {Candidate[]} candidates @param {string} fallbackAuthor @param {{ write?: boolean }} [opts]
 * @returns {Item[]}
 */
export function applyCandidates(dir, candidates, fallbackAuthor, opts = {}) {
  const write = opts.write !== false
  const rules = loadRules(dir)
  const decisions = loadDecisions(dir)
  attachConfirmations(dir, rules, decisions)
  const takenIds = new Set(rules.map((r) => r.id))
  let nextNumber = Number(nextDecisionNumber(dir))
  /** @type {Item[]} */
  const items = []
  for (const c of candidates) {
    /** @type {'rule'|'decision'} */
    const kind = c.kind === 'decision' ? 'decision' : 'rule'
    const author = oneLine(c.author || fallbackAuthor) || 'unknown'
    const title = scrub(oneLine(c.title)).text
    const body = scrub(String(c.body ?? '').trim()).text
    const tool = oneLine(c.origin?.tool)
    const source = oneLine(c.origin?.source)
    const base = { fingerprint: c.fingerprint, kind, title, tool, source }
    const pool = kind === 'decision' ? decisions : rules
    const match = findMatch(pool, kind, c)
    if (match) {
      if (authorsOf(match).includes(author)) { items.push({ ...base, action: 'known', id: match.id, file: match.rel, text: '', line: '' }); continue }
      const file = confirmationFile(dir, kind, match, author)
      if (write) writeConfirmation(dir, file, author)
      match.confirmed = [...(match.confirmed || []), author]
      items.push({ ...base, action: 'seen', id: match.id, file: relative(dir, file), seen: kind === 'rule' ? seenOf(match) : undefined,
        text: '', line: renderedLine({ ...match, kind }) })
      continue
    }
    if (kind === 'decision') {
      const id = String(nextNumber++).padStart(4, '0')
      const data = { id, title, status: 'accepted', date: today(), scope: scopeOf(c), authors: [author] }
      const from = [tool, source].filter(Boolean).join(' ') || 'agentlore'
      const text = `## Context\nCaptured from a coding agent session (${from}).\n\n## Decision\n${body}\n\n## Consequences\nNot recorded yet.\n`
      const file = join(decisionsDir(dir), `${id}-${slugify(title)}.md`)
      if (write) writeDecision(dir, data, text)
      const doc = { id, file, rel: relative(dir, file), data, body: text }
      decisions.push(doc)
      items.push({ ...base, action: 'new', id, file: relative(dir, file), text: body, line: renderedLine({ ...doc, kind }) })
      continue
    }
    const slug = slugify(title)
    let id = slug
    for (let i = 2; takenIds.has(id); i++) id = `${slug}-${i}`
    takenIds.add(id)
    const data = {
      id, title, status: 'approved', scope: scopeOf(c), created: today(), updated: today(),
      seen: 1, authors: [author], origin: [tool, source].filter(Boolean).join(' ') || 'agentlore',
    }
    const file = join(rulesDir(dir), `${id}.md`)
    if (write) writeRule(dir, data, body)
    const doc = { id, file, rel: relative(dir, file), data, body }
    rules.push(doc)
    items.push({ ...base, action: 'new', id, file: relative(dir, file), text: body, line: renderedLine({ ...doc, kind }) })
  }
  return items
}

/** Kept for callers of the earlier API; the implementation lives in src/git.js. */
export const newBranchName = git.newBranchName

/** @param {string} s */
const cell = (s) => oneLine(s).replace(/\|/g, '\\|')

/** @param {Item} i */
function change(i) {
  if (i.action === 'known') return 'already known'
  if (i.action === 'seen') return i.kind === 'rule' ? `seen +1 (now ${i.seen ?? 2})` : 'decision: author added'
  return i.kind === 'decision' ? 'new decision' : 'new rule'
}

/** Markdown table of the items that change something. @param {Item[]} items */
export function itemsTable(items) {
  const rows = items.filter((i) => i.action !== 'known')
    .map((i) => `| ${change(i)} | ${cell(i.title)}<br>\`${i.file}\` | ${cell(i.tool) || '-'} | ${cell(i.source) || '-'} |`)
  return ['| Change | Item | Origin tool | Source |', '|---|---|---|---|', ...rows].join('\n')
}

/** Most characters of one item's text in a PR body. */
export const PREVIEW_MAX = 600

/**
 * `text` as one inline code span, so nothing in it renders: no markdown, links, HTML or @mentions (which would notify
 * people). The fence is one backtick longer than any run inside.
 * @param {string} text
 */
export function codeSpan(text) {
  const longest = Math.max(0, ...(String(text).match(/`+/g) || []).map((r) => r.length))
  const fence = '`'.repeat(longest + 1)
  const pad = /^`|`$/.test(text) ? ' ' : ''
  return `${fence}${pad}${text}${pad}${fence}`
}

/** @param {string} s @param {number} max */
const clip = (s, max) => (s.length <= max ? s : `${s.slice(0, max - 1).trimEnd()}…`)

/**
 * Each item that changes something, as agents will read it in the compiled block (at most PREVIEW_MAX characters).
 * '' when there is none.
 * @param {Item[]} items
 */
export function previews(items) {
  const rows = items.filter((i) => i.action !== 'known' && i.line)
  if (!rows.length) return ''
  return ['**What agents will read**', '', ...rows.map((i) => `- ${codeSpan(clip(i.line.replace(/^- /, ''), PREVIEW_MAX))}`)].join('\n')
}

const WAITING = /<!-- agentlore:waiting -->[\s\S]*?<!-- \/agentlore:waiting -->/

/** The PR body line about learnings left in the inbox (between markers, so a later run can update it). @param {number} waiting @param {number} max @param {string} author */
export function waitingLine(waiting, max, author) {
  const text = waiting > 0
    ? `**${waiting} more ${waiting === 1 ? 'learning is' : 'learnings are'} waiting** in ${author}'s inbox. ` +
      `A agentlore PR holds at most ${max} (\`promote.maxPerPr\`); the rest come in the next PR once this one is merged or closed.`
    : `Nothing else is waiting in ${author}'s inbox.`
  return `<!-- agentlore:waiting -->${text}<!-- /agentlore:waiting -->`
}

/** How a reviewer changes the PR, and what happens after the merge. Shared by the PR body and its update comments. */
export const MERGE_NOTE = '**Merge = approve. Edit or delete files in this PR to change them.**'

/** @param {Item[]} items @param {string} author @param {any} cfg @param {number} [waiting] */
export function prBody(items, author, cfg, waiting = 0) {
  const hours = Number(cfg?.minIntervalHours ?? 24)
  return [
    `agentlore found ${learnings(items.filter((i) => i.action !== 'known').length)} in ${author}'s coding agent sessions.`,
    '',
    itemsTable(items),
    '',
    ...(previews(items) ? [previews(items), ''] : []),
    waitingLine(waiting, Number(cfg?.maxPerPr) || MAX_PER_PR, author),
    '',
    MERGE_NOTE,
    '',
    '- To change a learning, edit its file in this PR (Files changed tab, then "Edit file" in the file\'s menu); to drop one, delete its file. Nothing needs to be run: CI only lints `.agentlore/`.',
    `- This PR changes only \`.agentlore/\`. After it merges, the agentlore workflow regenerates CLAUDE.md, AGENTS.md and the other instruction files in one separate PR (without the workflow: run \`npx ${PACKAGE} compile\` and commit). Until then, Claude Code sessions on an up-to-date checkout already get the merged rules from the agentlore SessionStart hook.`,
    '- Decisions are added as `accepted`, so merging makes agents follow them. To keep one out of the instructions, set `status: proposed` in its file.',
    '- Every item was scrubbed for secrets, emails and home paths before it left the machine.',
    '',
    `<sub>While this PR is open, agentlore adds ${author}'s new learnings to it instead of opening another one ` +
      `(automatically after Claude Code sessions, at most once every ${hours} h). ` +
      `To turn auto-promote off, set \`"promote": { "auto": false }\` in \`.agentlore/config.json\`; \`npx ${PACKAGE} promote\` still works by hand.</sub>`,
  ].join('\n')
}

/**
 * Drops promoted candidates from the inbox and records them in the state.
 * @param {string} root @param {string[]} fps @param {{ prUrl?: string, branch?: string, compareUrl?: string }} out
 */
function finish(root, fps, out) {
  removeCandidates(root, fps)
  const s = /** @type {Record<string, any>} */ (loadState(root))
  s.promoted = [...new Set([...(s.promoted || []), ...fps])].slice(-1000)
  delete s.promoteError
  delete s.prFullAt
  if (out.branch) {
    s.lastPromote = nowIso()
    s.openPr = out.prUrl || ''
    s.openBranch = out.branch
    if (out.compareUrl) s.compareUrl = out.compareUrl
    else delete s.compareUrl
  }
  saveState(root, /** @type {any} */ (s))
}

/**
 * The promote flow. Expected failures come back as `status: 'error'`, never as exceptions.
 * The caller holds the lock (see `run` and the background command).
 * @param {string} root @param {any} config @param {{ auto?: boolean, dryRun?: boolean }} [opts]
 * @returns {Promise<PromoteResult>}
 */
export async function promote(root, config, opts = {}) {
  const auto = Boolean(opts.auto)
  const dryRun = Boolean(opts.dryRun)
  const cfg = { ...DEFAULTS.promote, ...(config?.promote || {}) }
  const maxPerPr = Math.max(1, Math.floor(Number(cfg.maxPerPr)) || MAX_PER_PR)
  /** @type {PromoteResult} */
  const res = {
    status: 'nothing', reason: '', items: [], author: '', base: '', branch: '', prUrl: '', compareUrl: '',
    reused: false, inPr: 0, waiting: 0, maxPerPr, error: '',
  }
  if (!root) return { ...res, status: 'error', error: 'not inside a git repository' }
  /** @param {string} reason @returns {PromoteResult} */
  const skip = (reason) => ({ ...res, status: 'skipped', reason })

  const state = /** @type {Record<string, any>} */ (loadState(root))
  if (auto) {
    if (cfg.auto === false) return skip('promote.auto is false')
    const hours = Number(cfg.minIntervalHours) || 0
    const last = Math.max(Date.parse(state.lastPromote || '') || 0, Date.parse(state.prFullAt || '') || 0)
    if (last && Date.now() - last < hours * 3_600_000) return skip('interval')
    const errAt = Date.parse(state.promoteError?.ts || '')
    if (errAt && Date.now() - errAt < ERROR_BACKOFF_MS) return skip('backoff after an error')
  }

  const done = new Set(state.promoted || [])
  const all = listCandidates(root)
  const leftovers = all.filter((c) => done.has(c.fingerprint)).map((c) => c.fingerprint)
  if (leftovers.length && !dryRun) removeCandidates(root, leftovers)
  const candidates = all.filter((c) => c && typeof c.fingerprint === 'string' && !done.has(c.fingerprint) &&
    (c.kind === 'rule' || c.kind === 'decision') && oneLine(c.title))
  if (!candidates.length) return res

  const author = git.userName(root) || oneLine(candidates[0].author) || 'unknown'
  const slug = slugify(author, 30)
  const prefix = String(cfg.branchPrefix ?? 'agentlore/')
  const remote = git.originUrl(root)
  const hasGh = Boolean(remote && git.hasGh())
  res.author = author
  if (auto && !remote) return skip('no origin remote')
  if (auto && !hasGh) return skip('gh not found')
  const lookup = hasGh ? git.lookupOpenPr(root, prefix, slug) : { ok: false, pr: null }
  // Without a working gh nobody can say whether a PR is open, so the branch this developer last pushed (state.openBranch)
  // is reused instead of starting a second branch on every run. It is left behind once it is gone from origin or
  // merged into base (checked after the fetch).
  /** @type {import('../git.js').OpenPr | null} */
  const open = lookup.pr || (!lookup.ok && remote && git.isAuthorBranch(state.openBranch, prefix, slug)
    ? { url: '', branch: String(state.openBranch) } : null)

  if (dryRun) {
    // Planned against your checkout, without fetching; an open PR is counted from the local remote-tracking refs.
    const base = git.defaultBranch(root, config)
    const baseRef = `refs/remotes/origin/${base}`
    const tip = open ? git.revParse(root, `refs/remotes/origin/${open.branch}`) : ''
    const target = open && (open.url || (tip && !(git.revParse(root, baseRef) && git.isAncestor(root, tip, baseRef)))) ? open : null
    const inPr = target && tip ? git.countChanged(root, baseRef, `refs/remotes/origin/${target.branch}`, LEARNING_PATHS) : 0
    const { known, fresh } = rankCandidates(root, candidates, author)
    const chosen = fresh.slice(0, Math.max(0, maxPerPr - inPr)).map((e) => e.c)
    const noGh = !remote ? 'no origin remote: a local branch would be created'
      : lookup.ok ? ''
      : target ? `gh not available: your branch ${target.branch} would get them and its compare URL printed`
      : 'gh not available: the branch would be pushed and a compare URL printed'
    return {
      ...res, status: 'dry-run', base, reused: Boolean(target), prUrl: target?.url || '', inPr,
      waiting: fresh.length - chosen.length, branch: target?.branch || git.newBranchName(prefix, slug),
      items: [...applyCandidates(root, chosen, author, { write: false }), ...applyCandidates(root, known, author, { write: false })],
      reason: noGh,
    }
  }

  /** @param {string} error @returns {PromoteResult} */
  const fail = (error) => {
    if (auto) saveState(root, /** @type {any} */ ({ ...loadState(root), promoteError: { ts: nowIso(), message: error } }))
    return { ...res, status: 'error', error }
  }

  let prepared = git.fetchBase(root, config, open)
  if (prepared.error) return fail(prepared.error)
  // A branch known only from the state that base already contains was merged: start a new one.
  if (prepared.open && !prepared.open.url && git.isAncestor(root, prepared.start, `refs/remotes/origin/${prepared.base}`)) {
    prepared = { ...prepared, open: null, start: `refs/remotes/origin/${prepared.base}` }
  }
  res.base = prepared.base
  /**
   * One open agentlore PR per author, holding at most maxPerPr learnings: a full PR gets nothing more.
   * @param {import('../git.js').Prepared} p @returns {PromoteResult | null}
   */
  const whenFull = (p) => {
    if (!p.open) return null
    res.inPr = git.countChanged(root, `refs/remotes/origin/${p.base}`, p.start, LEARNING_PATHS)
    if (res.inPr < maxPerPr) return null
    if (auto) saveState(root, /** @type {any} */ ({ ...loadState(root), prFullAt: nowIso() }))
    return { ...res, status: 'full', prUrl: p.open.url, branch: p.open.branch, reused: true, waiting: candidates.length }
  }
  const full = whenFull(prepared)
  if (full) return full

  /** @type {Candidate[]} */
  let chosen = []
  /** @type {Candidate[]} */
  let known = []
  /** @param {import('../git.js').Prepared} p */
  const attempt = (p) => git.withTempWorktree(root, config, git.newBranchName(prefix, slug), (dir, info) => {
    // Pick at most the room left in this PR; known learnings just leave the inbox; the rest wait for the next run.
    const ranked = rankCandidates(dir, candidates, author)
    known = ranked.known
    chosen = ranked.fresh.slice(0, Math.max(0, maxPerPr - res.inPr)).map((e) => e.c)
    res.waiting = ranked.fresh.length - chosen.length
    const items = applyCandidates(dir, chosen, author, { write: true })
    res.items = [...items, ...applyCandidates(dir, known, author, { write: false })]
    const changed = items.filter((i) => i.action !== 'known').length
    if (!changed) return null
    const message = `agentlore: ${learnings(changed)} from ${author}`
    const body = prBody(items, author, { ...cfg, maxPerPr }, res.waiting)
    if (!info.open) return { message, title: message, body }
    const fullNote = res.waiting ? `\n\n${res.waiting} more waiting in the inbox: this PR is full (\`promote.maxPerPr\` = ${maxPerPr}).` : ''
    return {
      message,
      title: (w, base) => {
        res.inPr = git.countChanged(w, `refs/remotes/origin/${base}`, 'HEAD', LEARNING_PATHS) || res.inPr + changed
        return `agentlore: ${learnings(res.inPr)} from ${author}`
      },
      body, // used only when the branch has no PR yet (another run pushed it but did not open one)
      comment: [`agentlore added ${learnings(changed)}:`, itemsTable(items), previews(items), fullNote.trim(), MERGE_NOTE]
        .filter(Boolean).join('\n\n'),
      updateBody: (body) => body.replace(WAITING, waitingLine(res.waiting, maxPerPr, author)),
    }
  }, { prepared: p, sign: !auto, draft: cfg.draft !== false, labels: asList(cfg.labels).filter(Boolean), gh: hasGh })

  let wt = await attempt(prepared)
  if (wt.status === 'error' && wt.retryBranch) {
    // Another run of this author pushed the same branch first. Never open a second branch and PR with the same
    // learnings: fetch that branch and append to it (learnings it already holds come back as known).
    const again = git.fetchBase(root, config, { url: '', branch: wt.retryBranch })
    if (!again.error && again.open) {
      prepared = again
      const nowFull = whenFull(again)
      if (nowFull) return nowFull
      wt = await attempt(again)
    }
  }

  if (wt.status === 'error') return fail(wt.error)
  const fps = [...chosen, ...known].map((c) => c.fingerprint)
  if (wt.status === 'none') {
    finish(root, fps, {})
    return { ...res, status: chosen.length || !res.waiting ? 'known' : 'full', prUrl: prepared.open?.url || '' }
  }
  finish(root, fps, { prUrl: wt.prUrl, branch: wt.branch, compareUrl: wt.compareUrl })
  return { ...res, status: wt.status, branch: wt.branch, prUrl: wt.prUrl, compareUrl: wt.compareUrl, reused: wt.reused, error: wt.error }
}

/**
 * @param {PromoteResult} r @param {(line: string) => void} out @param {(line: string) => void} err
 * @param {{ verbose?: boolean }} [opts] verbose: also print the scrubbed text each new item puts in the repository
 */
function report(r, out, err, opts = {}) {
  const n = r.items.filter((i) => i.action !== 'known').length
  const max = opts.verbose ? Infinity : 20
  const list = () => {
    for (const i of r.items.slice(0, max)) {
      out(`  ${change(i).padEnd(24)} ${i.title}  (${i.file})`)
      if (!opts.verbose) continue
      if (i.action === 'new') for (const line of String(i.text || '(no text)').split('\n')) out(`      ${line}`)
      else if (i.action === 'seen') out('      (only your name is added; this learning\'s text stays on this machine)')
    }
    if (r.items.length > max) out(`  ... and ${r.items.length - max} more (--verbose lists all)`)
  }
  const waiting = () => { if (r.waiting) out(`  ${r.waiting} more stay in your inbox (at most ${r.maxPerPr} per PR, promote.maxPerPr)`) }
  switch (r.status) {
    case 'nothing': out('agentlore: nothing to promote'); break
    case 'skipped': out(`agentlore: skipped (${r.reason})`); break
    case 'known': out(`agentlore: all ${r.items.length} learnings are already team rules; inbox cleared`); break
    case 'full':
      out(`agentlore: your open PR already holds ${r.inPr} of ${r.maxPerPr} learnings: ${r.prUrl}`)
      out(`  ${learnings(r.waiting)} wait in your inbox until it is merged or closed`)
      break
    case 'dry-run': {
      const where = !r.reused ? `on a new branch ${r.branch}` : r.prUrl ? `to the open PR ${r.prUrl}` : `to your branch ${r.branch}`
      out(`agentlore: would promote ${learnings(n)} from ${r.author} ${where} (base ${r.base})`)
      list()
      waiting()
      if (r.reason) out(`  ${r.reason}`)
      out(`  dry run: nothing was written${opts.verbose ? '' : '; --verbose shows the text that would leave this machine'}`)
      break
    }
    case 'created': out(`agentlore: opened a draft PR with ${learnings(n)}: ${r.prUrl}`); list(); waiting(); break
    case 'updated': out(`agentlore: added ${learnings(n)} to ${r.prUrl}`); list(); waiting(); break
    case 'pushed':
      out(r.reused ? `agentlore: added ${learnings(n)} to your branch ${r.branch}` : `agentlore: pushed ${learnings(n)} to the branch ${r.branch}`)
      if (opts.verbose) list()
      if (!r.compareUrl) out('  open a PR for it on your git host')
      else out(r.reused ? `  open its PR, or find the one already open: ${r.compareUrl}` : `  open a PR: ${r.compareUrl}`)
      if (r.error) out(`  (${r.error})`)
      break
    case 'local':
      out(`agentlore: no origin remote; committed ${learnings(n)} to the local branch ${r.branch}`)
      if (opts.verbose) list()
      break
    case 'error': err(`agentlore promote: ${r.error}`); break
  }
}

/**
 * `promote [--auto] [--dry-run] [--verbose] [--json]`. With --auto it prints nothing and always exits 0. --verbose also
 * prints the scrubbed text of each new learning: exactly what leaves this machine.
 * @param {string[]} args @param {any} ctx @returns {Promise<number>}
 */
export async function run(args, ctx) {
  const flags = { ...(ctx.flags || {}), ...parseArgs(args).flags }
  const auto = Boolean(flags.auto)
  const dryRun = Boolean(flags['dry-run'])
  const verbose = Boolean(flags.verbose)
  if (!ctx.root) { if (!auto) ctx.err('agentlore: not inside a git repository'); return auto ? 0 : 2 }
  let locked = false
  if (!dryRun) {
    locked = acquireLock(ctx.root)
    if (!locked) {
      if (!auto) ctx.err('agentlore: a background agentlore run is in progress; try again in a minute')
      return auto ? 0 : 2
    }
  }
  /** @type {PromoteResult} */
  let r
  try {
    r = await promote(ctx.root, ctx.config, { auto, dryRun })
  } catch (e) {
    if (auto) return 0
    throw e
  } finally {
    if (locked) releaseLock(ctx.root)
  }
  if (auto) return 0
  if (ctx.json) ctx.emit(r)
  else report(r, ctx.out, ctx.err, { verbose })
  return r.status === 'error' ? 2 : 0
}
