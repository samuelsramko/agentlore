// teamctx promote: turns inbox candidates into a branch and a draft PR without touching the user's checkout. See SPEC.md "Promote".
import { readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import { parseArgs } from '../cli.js'
import { compile } from '../compile.js'
import { DEFAULTS, loadConfig } from '../config.js'
import { stringify } from '../frontmatter.js'
import * as git from '../git.js'
import { acquireLock, listCandidates, loadState, releaseLock, removeCandidates, saveState } from '../inbox.js'
import { asList, loadDecisions, loadRules, nextDecisionNumber, writeDecision, writeRule } from '../model.js'
import { decisionsDir, rulesDir, stateDir } from '../paths.js'
import { scrub } from '../scrub.js'
import { fingerprint, nowIso, run as exec, similarity, slugify, today, which, writeFileAtomic } from '../util.js'

/**
 * @typedef {import('../inbox.js').Candidate} Candidate
 * @typedef {{ fingerprint: string, kind: 'rule'|'decision', action: 'new'|'seen'|'known', id: string, title: string,
 *   file: string, tool: string, source: string, seen?: number }} Item
 * @typedef {{ status: 'nothing'|'skipped'|'dry-run'|'known'|'full'|'created'|'updated'|'pushed'|'local'|'error',
 *   reason: string, items: Item[], author: string, base: string, branch: string, prUrl: string, compareUrl: string,
 *   reused: boolean, inPr: number, waiting: number, maxPerPr: number, error: string }} PromoteResult
 * @typedef {{ c: Candidate, seen: number }} Ranked
 */

const SIMILAR = 0.8
/** Default for `promote.maxPerPr`: a PR stays reviewable. */
export const MAX_PER_PR = 15
const LEARNING_PATHS = ['.teamctx/rules', '.teamctx/decisions']
const ERROR_BACKOFF_MS = 60 * 60_000
const GH_ENV = { GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', GH_SPINNER_DISABLED: '1', NO_COLOR: '1' }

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

/** Same fingerprint, or word-set similarity >= 0.8 on title + body. @param {{ title: string, body: string }} a @param {Candidate} c */
const matches = (a, c) =>
  fingerprint(a.title, a.body) === c.fingerprint || similarity(`${a.title} ${a.body}`, `${c.title} ${c.body}`) >= SIMILAR

/** @param {Candidate} c */
const scopeOf = (c) => (Array.isArray(c.scope) && c.scope.length ? c.scope.map(String) : ['**'])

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
  /** @type {Candidate[]} */
  const known = []
  /** @type {Ranked[]} */
  const fresh = []
  for (const c of candidates) {
    const kind = c.kind === 'decision' ? 'decision' : 'rule'
    const author = oneLine(c.author || fallbackAuthor) || 'unknown'
    const match = (kind === 'decision' ? decisions : rules).find((it) => matches(itemText(it, kind), c))
    const authors = match ? asList(match.data.authors) : []
    if (match && authors.includes(author)) { known.push(c); continue }
    const seen = match ? (Number(match.data.seen) || authors.length || 1) + 1 : (Number(/** @type {any} */ (c).seen) || 1)
    fresh.push({ c, seen })
  }
  return { known, fresh: rank(fresh) }
}

const WAITING = /<!-- teamctx:waiting -->[\s\S]*?<!-- \/teamctx:waiting -->/

/** The PR body line about learnings left in the inbox (between markers, so a later run can update it). @param {number} waiting @param {number} max @param {string} author */
export function waitingLine(waiting, max, author) {
  const text = waiting > 0
    ? `**${waiting} more ${waiting === 1 ? 'learning is' : 'learnings are'} waiting** in ${author}'s inbox. ` +
      `A teamctx PR holds at most ${max} (\`promote.maxPerPr\`); the rest come in the next PR once this one is merged or closed.`
    : `Nothing else is waiting in ${author}'s inbox.`
  return `<!-- teamctx:waiting -->${text}<!-- /teamctx:waiting -->`
}

/**
 * Merges candidates into the rules and decisions under `dir`: a match gets `seen` + 1 and the author; anything else
 * becomes a new rule (approved, seen 1) or decision (proposed, next number). With `write: false` nothing is written.
 * @param {string} dir @param {Candidate[]} candidates @param {string} fallbackAuthor @param {{ write?: boolean }} [opts]
 * @returns {Item[]}
 */
export function applyCandidates(dir, candidates, fallbackAuthor, opts = {}) {
  const write = opts.write !== false
  const rules = loadRules(dir)
  const decisions = loadDecisions(dir)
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
    const match = pool.find((it) => matches(itemText(it, kind), c))
    if (match) {
      const authors = asList(match.data.authors)
      if (authors.includes(author)) { items.push({ ...base, action: 'known', id: match.id, file: match.rel }); continue }
      match.data.authors = [...authors, author]
      if (kind === 'rule') {
        match.data.seen = (Number(match.data.seen) || 1) + 1
        match.data.updated = today()
      }
      if (write) writeFileAtomic(match.file, stringify(match.data, match.body))
      items.push({ ...base, action: 'seen', id: match.id, file: match.rel, seen: Number(match.data.seen) || undefined })
      continue
    }
    if (kind === 'decision') {
      const id = String(nextNumber++).padStart(4, '0')
      const data = { id, title, status: 'proposed', date: today(), scope: scopeOf(c), authors: [author] }
      const from = [tool, source].filter(Boolean).join(' ') || 'teamctx'
      const text = `## Context\nCaptured from a coding agent session (${from}). Add the background before accepting.\n\n` +
        `## Decision\n${body}\n\n## Consequences\nTo be filled in before accepting.\n`
      const file = join(decisionsDir(dir), `${id}-${slugify(title)}.md`)
      if (write) writeDecision(dir, data, text)
      decisions.push({ id, file, rel: relative(dir, file), data, body: text })
      items.push({ ...base, action: 'new', id, file: relative(dir, file) })
      continue
    }
    const slug = slugify(title)
    let id = slug
    for (let i = 2; takenIds.has(id); i++) id = `${slug}-${i}`
    takenIds.add(id)
    const data = {
      id, title, status: 'approved', scope: scopeOf(c), created: today(), updated: today(),
      seen: 1, authors: [author], origin: [tool, source].filter(Boolean).join(' ') || 'teamctx',
    }
    const file = join(rulesDir(dir), `${id}.md`)
    if (write) writeRule(dir, data, body)
    rules.push({ id, file, rel: relative(dir, file), data, body })
    items.push({ ...base, action: 'new', id, file: relative(dir, file) })
  }
  return items
}

/** `<prefix><author-slug>-<YYYYMMDD-HHmm>` (UTC). @param {string} prefix @param {string} slug @param {Date} [at] */
export function newBranchName(prefix, slug, at = new Date()) {
  const s = at.toISOString()
  return `${prefix}${slug}-${s.slice(0, 4)}${s.slice(5, 7)}${s.slice(8, 10)}-${s.slice(11, 13)}${s.slice(14, 16)}`
}

/** @param {string} s */
const cell = (s) => oneLine(s).replace(/\|/g, '\\|')

/** @param {Item} i */
function change(i) {
  if (i.action === 'known') return 'already known'
  if (i.action === 'seen') return i.kind === 'rule' ? `seen +1 (now ${i.seen ?? 2})` : 'decision: author added'
  return i.kind === 'decision' ? 'new decision (proposed)' : 'new rule'
}

/** Markdown table of the items that change something. @param {Item[]} items */
export function itemsTable(items) {
  const rows = items.filter((i) => i.action !== 'known')
    .map((i) => `| ${change(i)} | ${cell(i.title)}<br>\`${i.file}\` | ${cell(i.tool) || '-'} | ${cell(i.source) || '-'} |`)
  return ['| Change | Item | Origin tool | Source |', '|---|---|---|---|', ...rows].join('\n')
}

/** @param {Item[]} items @param {string} author @param {any} cfg @param {number} [waiting] */
export function prBody(items, author, cfg, waiting = 0) {
  const hours = Number(cfg?.minIntervalHours ?? 24)
  return [
    `teamctx found ${learnings(items.filter((i) => i.action !== 'known').length)} in ${author}'s coding agent sessions.`,
    '',
    itemsTable(items),
    '',
    waitingLine(waiting, Number(cfg?.maxPerPr) || MAX_PER_PR, author),
    '',
    '**Merge = approve. Edit or delete files in this PR to change them.**',
    '',
    '- Rules compile into the agent instruction files (CLAUDE.md, AGENTS.md, ...) when this merges.',
    '- Decisions arrive as `proposed`; set `status: accepted` to make agents follow them.',
    '- Every item was scrubbed for secrets, emails and home paths before it left the machine.',
    '',
    `<sub>While this PR is open, teamctx adds ${author}'s new learnings to it instead of opening another one ` +
      `(automatically after Claude Code sessions, at most once every ${hours} h). ` +
      'To turn auto-promote off, set `"promote": { "auto": false }` in `.teamctx/config.json`; `npx teamctx promote` still works by hand.</sub>',
  ].join('\n')
}

/** @param {string[]} args @param {string} cwd */
const gh = (args, cwd) => exec('gh', args, { cwd, timeout: 60_000, env: GH_ENV })

/** @param {string} s */
const urlIn = (s) => (String(s).match(/https?:\/\/\S+/g) || []).pop() || ''

/** @param {string} s */
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * This author's open teamctx PR, if any (`gh pr list --author @me`, filtered by the branch pattern).
 * @param {string} root @param {string} prefix @param {string} slug @returns {{ url: string, branch: string } | null}
 */
export function findOpenPr(root, prefix, slug) {
  const r = gh(['pr', 'list', '--state', 'open', '--author', '@me', '--json', 'number,url,headRefName', '--limit', '100'], root)
  if (r.code !== 0) return null
  let list
  try { list = JSON.parse(r.stdout) } catch { return null }
  const re = new RegExp(`^${escapeRe(prefix)}${escapeRe(slug)}-\\d{8}-\\d{4}(-\\d+)?$`)
  const pr = (Array.isArray(list) ? list : []).find((p) => p && typeof p.headRefName === 'string' && re.test(p.headRefName) && p.url)
  return pr ? { url: String(pr.url), branch: pr.headRefName } : null
}

/** @param {string} root @param {string} branch @returns {string} */
function prForBranch(root, branch) {
  const r = gh(['pr', 'list', '--state', 'open', '--head', branch, '--json', 'url', '--limit', '1'], root)
  try { return r.code === 0 ? String(JSON.parse(r.stdout)[0]?.url || '') : '' } catch { return '' }
}

/**
 * `gh pr create`. Labels are created first (`gh label create --force`, failure ignored) because `--label` fails on a
 * missing label; if the create still fails it is retried once without labels, and once more without `--draft` when the
 * repository does not support draft PRs.
 * @param {string} root @param {{ branch: string, base: string, title: string, body: string, draft: boolean, labels: string[] }} o
 * @returns {{ url: string, error: string }}
 */
export function createPr(root, o) {
  for (const l of o.labels) gh(['label', 'create', l, '--color', '5319e7', '--description', 'Shared agent context from teamctx', '--force'], root)
  const core = ['pr', 'create', '--head', o.branch, '--base', o.base, '--title', o.title, '--body', o.body]
  const draft = o.draft ? ['--draft'] : []
  const attempts = [[...core, ...draft, ...o.labels.flatMap((l) => ['--label', l])]]
  if (o.labels.length) attempts.push([...core, ...draft])
  let error = ''
  for (let n = 0; n < attempts.length; n++) {
    if (n > 0) { const existing = prForBranch(root, o.branch); if (existing) return { url: existing, error: '' } }
    const r = gh(attempts[n], root)
    const url = urlIn(r.stdout)
    if (r.code === 0 && url) return { url, error: '' }
    error = git.firstLine(r.stderr) || `gh exited ${r.code}`
    if (r.code === 127 || /auth|logged in|login/i.test(error)) break
    if (n === attempts.length - 1 && draft.length && /draft/i.test(error)) attempts.push(core)
  }
  return { url: '', error }
}

/** Files compile generates (safe to take from base and regenerate when a merge conflicts on them). @param {string} path */
const isGenerated = (path) =>
  /^(CLAUDE\.md|AGENTS\.md|\.github\/copilot-instructions\.md|\.cursor\/rules\/teamctx[^/]*\.mdc|\.windsurf\/rules\/teamctx\.md)$/.test(path)

/** Removes worktrees left behind by an interrupted run. @param {string} root @param {string} sdir */
function cleanupWorktrees(root, sdir) {
  try { for (const f of readdirSync(sdir)) if (f.startsWith('wt-')) git.worktreeRemove(root, join(sdir, f)) } catch {}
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
 * The promote machinery. Expected failures come back as `status: 'error'`, never as exceptions.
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
  const prefix = String(cfg.branchPrefix ?? 'teamctx/')
  const remote = git.originUrl(root)
  const hasGh = Boolean(remote && which('gh'))
  res.author = author
  if (auto && !remote) return skip('no origin remote')
  if (auto && !hasGh) return skip('gh not found')
  let base = git.defaultBranch(root, config)
  let open = hasGh ? findOpenPr(root, prefix, slug) : null

  if (dryRun) {
    // Planned against your checkout, without fetching; an open PR is counted from the local remote-tracking refs.
    const inPr = open && git.revParse(root, `refs/remotes/origin/${open.branch}`)
      ? git.countChanged(root, `refs/remotes/origin/${base}`, `refs/remotes/origin/${open.branch}`, LEARNING_PATHS) : 0
    const { known, fresh } = rankCandidates(root, candidates, author)
    const chosen = fresh.slice(0, Math.max(0, maxPerPr - inPr)).map((e) => e.c)
    return {
      ...res, status: 'dry-run', base, reused: Boolean(open), prUrl: open?.url || '', inPr,
      waiting: fresh.length - chosen.length, branch: open?.branch || newBranchName(prefix, slug),
      items: [...applyCandidates(root, chosen, author, { write: false }), ...applyCandidates(root, known, author, { write: false })],
      reason: !remote ? 'no origin remote: a local branch would be created' : hasGh ? '' : 'gh not found: the branch would be pushed and a compare URL printed',
    }
  }

  /** @param {string} error @returns {PromoteResult} */
  const fail = (error) => {
    if (auto) saveState(root, /** @type {any} */ ({ ...loadState(root), promoteError: { ts: nowIso(), message: error } }))
    return { ...res, status: 'error', error }
  }

  const sdir = stateDir(root)
  cleanupWorktrees(root, sdir)
  let start = ''
  if (remote) {
    const f = git.fetchBranch(root, base)
    if (f.code !== 0) {
      const head = git.remoteHead(root)
      if (head && head !== base && git.fetchBranch(root, head).code === 0) base = head
      else return fail(`could not fetch origin/${base}: ${git.firstLine(f.stderr)}`)
    }
    start = `refs/remotes/origin/${base}`
    if (open) {
      if (git.fetchBranch(root, open.branch).code === 0) start = `refs/remotes/origin/${open.branch}`
      else open = null
    }
    if (open) {
      // One open teamctx PR per author, holding at most maxPerPr learnings: a full PR gets nothing more.
      res.inPr = git.countChanged(root, `refs/remotes/origin/${base}`, start, LEARNING_PATHS)
      if (res.inPr >= maxPerPr) {
        if (auto) saveState(root, /** @type {any} */ ({ ...loadState(root), prFullAt: nowIso() }))
        return { ...res, status: 'full', base, prUrl: open.url, branch: open.branch, reused: true, waiting: candidates.length }
      }
    }
  } else {
    start = git.revParse(root, `refs/heads/${base}`) ? `refs/heads/${base}` : 'HEAD'
  }
  res.base = base
  if (!git.fileExistsAt(root, start, '.teamctx/config.json')) {
    return fail(`teamctx is not set up on ${remote ? 'origin/' : ''}${base} yet: commit .teamctx/ and push it first`)
  }

  const wt = join(sdir, `wt-${Date.now()}-${process.pid}`)
  try {
    const added = git.worktreeAdd(root, wt, start)
    if (added.code !== 0) return fail(`git worktree add failed: ${git.firstLine(added.stderr)}`)
    // Bring the open PR up to date with base, so another merged teamctx PR does not leave its generated blocks conflicting.
    if (open) git.mergeInto(wt, `refs/remotes/origin/${base}`, isGenerated, `teamctx: merge ${base}`, { sign: !auto })

    // Pick at most the room left in this PR; known learnings just leave the inbox; the rest wait for the next run.
    const { known, fresh } = rankCandidates(wt, candidates, author)
    const chosen = fresh.slice(0, Math.max(0, maxPerPr - res.inPr)).map((e) => e.c)
    res.waiting = fresh.length - chosen.length
    const knownItems = applyCandidates(wt, known, author, { write: false })
    const items = applyCandidates(wt, chosen, author, { write: true })
    res.items = [...items, ...knownItems]
    const fps = [...chosen, ...known].map((c) => c.fingerprint)
    const changed = items.filter((i) => i.action !== 'known')
    if (!changed.length) {
      finish(root, fps, {})
      return { ...res, status: chosen.length || !res.waiting ? 'known' : 'full', prUrl: open?.url || '' }
    }

    const compiled = compile(wt, loadConfig(wt))
    const message = `teamctx: ${learnings(changed.length)} from ${author}`
    const c = git.commit(wt, ['.teamctx', ...compiled.written], message, { sign: !auto })
    if (c.code !== 0) return fail(`git commit failed: ${git.firstLine(c.stderr)}`)

    if (!remote) {
      const branch = newBranchName(prefix, slug)
      const b = git.createBranch(root, branch, git.revParse(wt, 'HEAD'))
      if (b.code !== 0) return fail(`git branch failed: ${git.firstLine(b.stderr)}`)
      finish(root, fps, { branch })
      return { ...res, status: 'local', branch }
    }

    let branch = open ? open.branch : newBranchName(prefix, slug)
    let p = git.push(wt, branch)
    if (p.code !== 0 && !open) { branch = `${branch}-2`; p = git.push(wt, branch) }
    if (p.code !== 0) return fail(`git push failed: ${git.firstLine(p.stderr)}`)
    res.branch = branch

    if (open) {
      const total = git.countChanged(wt, `refs/remotes/origin/${base}`, 'HEAD', LEARNING_PATHS) || changed.length
      const edit = ['pr', 'edit', open.url, '--title', `teamctx: ${learnings(total)} from ${author}`]
      const view = gh(['pr', 'view', open.url, '--json', 'body'], root)
      let body = ''
      try { body = String(JSON.parse(view.stdout).body ?? '') } catch {}
      if (view.code === 0 && WAITING.test(body)) edit.push('--body', body.replace(WAITING, waitingLine(res.waiting, maxPerPr, author)))
      gh(edit, root)
      const waitingNote = res.waiting ? `\n\n${res.waiting} more waiting in the inbox: this PR is full (\`promote.maxPerPr\` = ${maxPerPr}).` : ''
      gh(['pr', 'comment', open.url, '--body',
        `teamctx added ${learnings(changed.length)}:\n\n${itemsTable(items)}${waitingNote}\n\nMerge = approve. Edit or delete files in this PR to change them.`], root)
      finish(root, fps, { prUrl: open.url, branch })
      return { ...res, status: 'updated', prUrl: open.url, reused: true, inPr: total }
    }
    if (hasGh) {
      const pr = createPr(root, {
        branch, base, title: message, body: prBody(items, author, { ...cfg, maxPerPr }, res.waiting),
        draft: cfg.draft !== false, labels: asList(cfg.labels).filter(Boolean),
      })
      if (pr.url) { finish(root, fps, { prUrl: pr.url, branch }); return { ...res, status: 'created', prUrl: pr.url } }
      res.error = `gh pr create failed: ${pr.error}`
    }
    const compare = git.compareUrl(remote, base, branch)
    finish(root, fps, { compareUrl: compare, branch })
    return { ...res, status: 'pushed', compareUrl: compare }
  } finally {
    git.worktreeRemove(root, wt)
  }
}

/** @param {PromoteResult} r @param {(line: string) => void} out @param {(line: string) => void} err */
function report(r, out, err) {
  const n = r.items.filter((i) => i.action !== 'known').length
  const list = () => {
    for (const i of r.items.slice(0, 20)) out(`  ${change(i).padEnd(24)} ${i.title}  (${i.file})`)
    if (r.items.length > 20) out(`  ... and ${r.items.length - 20} more`)
  }
  const waiting = () => { if (r.waiting) out(`  ${r.waiting} more stay in your inbox (at most ${r.maxPerPr} per PR, promote.maxPerPr)`) }
  switch (r.status) {
    case 'nothing': out('teamctx: nothing to promote'); break
    case 'skipped': out(`teamctx: skipped (${r.reason})`); break
    case 'known': out(`teamctx: all ${r.items.length} learnings are already team rules; inbox cleared`); break
    case 'full':
      out(`teamctx: your open PR already holds ${r.inPr} of ${r.maxPerPr} learnings: ${r.prUrl}`)
      out(`  ${learnings(r.waiting)} wait in your inbox until it is merged or closed`)
      break
    case 'dry-run':
      out(`teamctx: would promote ${learnings(n)} from ${r.author} ${r.reused ? `to the open PR ${r.prUrl}` : `on a new branch ${r.branch}`} (base ${r.base})`)
      list()
      waiting()
      if (r.reason) out(`  ${r.reason}`)
      out('  dry run: nothing was written')
      break
    case 'created': out(`teamctx: opened a draft PR with ${learnings(n)}: ${r.prUrl}`); list(); waiting(); break
    case 'updated': out(`teamctx: added ${learnings(n)} to ${r.prUrl}`); list(); waiting(); break
    case 'pushed':
      out(`teamctx: pushed ${learnings(n)} to the branch ${r.branch}`)
      out(r.compareUrl ? `  open a PR: ${r.compareUrl}` : '  open a PR for it on your git host')
      if (r.error) out(`  (${r.error})`)
      break
    case 'local': out(`teamctx: no origin remote; committed ${learnings(n)} to the local branch ${r.branch}`); break
    case 'error': err(`teamctx promote: ${r.error}`); break
  }
}

/** `promote [--auto] [--dry-run] [--json]`. With --auto it prints nothing and always exits 0. @param {string[]} args @param {any} ctx @returns {Promise<number>} */
export async function run(args, ctx) {
  const flags = { ...(ctx.flags || {}), ...parseArgs(args).flags }
  const auto = Boolean(flags.auto)
  const dryRun = Boolean(flags['dry-run'])
  if (!ctx.root) { if (!auto) ctx.err('teamctx: not inside a git repository'); return auto ? 0 : 2 }
  let locked = false
  if (!dryRun) {
    locked = acquireLock(ctx.root)
    if (!locked) {
      if (!auto) ctx.err('teamctx: a background teamctx run is in progress; try again in a minute')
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
  else report(r, ctx.out, ctx.err)
  return r.status === 'error' ? 2 : 0
}
