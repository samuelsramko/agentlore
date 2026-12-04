// agentlore prune [--write] [--in-place] [--pr] [--issue] [--json]: reports expired rules, stale refs, duplicates,
// superseded decisions still referenced, and old single-sighting rules without refs. --write --in-place deletes
// expired and duplicate rules (keeping the one seen most) and recompiles. --issue opens or updates the GitHub
// issue "agentlore: weekly context review". See SPEC.md "Prune" and docs/prune.md.
import { existsSync, rmSync } from 'node:fs'
import { basename } from 'node:path'
import { PACKAGE } from '../cli.js'
import { compile } from '../compile.js'
import { asList, isActiveRule, removeConfirmations, seenOf } from '../model.js'
import { ctxDir } from '../paths.js'
import { run as exec, today, which } from '../util.js'
import { duplicates } from '../checks/duplicate.js'
import { isExpired } from '../checks/expired.js'
import { liveDocs, loadDocs, plural } from '../checks/index.js'
import { staleRefs } from '../checks/stale.js'

export const ISSUE_TITLE = 'agentlore: weekly context review'

/**
 * @typedef {{ id: string, file: string, expires: string }} ExpiredItem
 * @typedef {{ id: string, file: string, keep: string, keepFile: string, score: number, reason: 'text'|'title' }} DuplicateItem
 * @typedef {{ id: string, file: string, ref: string, reason: string }} StaleItem
 * @typedef {{ id: string, file: string, by: string, problem: string, referencedBy: string[] }} SupersededItem
 * @typedef {{ id: string, file: string, since: string, days: number }} LowSignalItem
 * @typedef {{ expired: ExpiredItem[], duplicates: DuplicateItem[], stale: StaleItem[], superseded: SupersededItem[], lowSignal: LowSignalItem[], total: number, deletable: number, rules: number, decisions: number }} PruneReport
 */

/** Whole days from a YYYY-MM-DD date to another. @param {string} from @param {string} to */
const days = (from, to) => Math.floor((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000)

/** @param {string} s */
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * @param {string} root @param {any} config @param {{ on?: string }} [opts]
 * @returns {PruneReport}
 */
export function pruneReport(root, config, opts = {}) {
  const on = opts.on || today()
  const expireDays = Number(config?.prune?.expireDays ?? 180)
  const { rules, decisions } = loadDocs(root)

  const expired = rules.filter((r) => isExpired(r, on)).map((r) => ({ id: r.id, file: r.rel, expires: String(r.data.expires) }))
  const dups = duplicates(rules, on).map((d) => ({ id: d.drop.id, file: d.drop.rel, keep: d.keep.id, keepFile: d.keep.rel, score: Number(d.score.toFixed(2)), reason: d.reason }))
  const stale = staleRefs(root, liveDocs(rules, decisions, on)).map(({ doc, ref, reason }) => ({ id: doc.id, file: doc.rel, ref, reason }))

  // Superseded decisions: status "superseded", or listed in an accepted decision's `supersedes`.
  /** @type {Map<string, string>} superseded id -> id of the decision that supersedes it */
  const supersededBy = new Map()
  for (const d of decisions) {
    if (String(d.data.status) !== 'accepted') continue
    for (const s of asList(d.data.supersedes)) supersededBy.set(String(s), String(d.data.id ?? d.id))
  }
  for (const d of decisions) if (String(d.data.status) === 'superseded' && !supersededBy.has(String(d.data.id ?? d.id))) supersededBy.set(String(d.data.id ?? d.id), '')
  /** @type {SupersededItem[]} */
  const superseded = []
  for (const d of decisions) {
    const id = String(d.data.id ?? d.id)
    if (!supersededBy.has(id)) continue
    const by = supersededBy.get(id) || ''
    const mention = new RegExp(`${escapeRe(basename(d.rel))}|decisions/${escapeRe(id)}\\b|\\b(?:decision|adr)\\s*#?\\s*${escapeRe(id)}\\b`, 'i')
    const referencedBy = [
      ...rules.filter((r) => isActiveRule(r, on)).filter((r) => mention.test(`${r.data.title ?? ''}\n${r.body}\n${asList(r.data.refs).join('\n')}`)),
      ...decisions.filter((o) => o !== d && String(o.data.status) === 'accepted' && !asList(o.data.supersedes).map(String).includes(id))
        .filter((o) => mention.test(`${o.body}\n${asList(o.data.refs).join('\n')}`)),
    ].map((x) => x.rel)
    const stillAccepted = String(d.data.status) === 'accepted'
    if (!stillAccepted && !referencedBy.length) continue
    const problem = stillAccepted
      ? `superseded by ${by} but still accepted, so it still compiles; set its status to superseded`
      : `superseded${by ? ` by ${by}` : ''} but still referenced by ${referencedBy.join(', ')}`
    superseded.push({ id, file: d.rel, by, problem, referencedBy })
  }

  // Low-signal: learned once (`seen: 1` and no other developer's confirmation), never tied to a file, and old.
  const gone = new Set([...expired.map((e) => e.file), ...dups.map((d) => d.file)])
  /** @type {LowSignalItem[]} */
  const lowSignal = []
  for (const r of rules) {
    if (gone.has(r.rel) || r.data.seen !== 1 || seenOf(r) > 1 || asList(r.data.refs).length) continue
    const since = String(r.data.updated ?? r.data.created ?? '')
    if (!/^\d{4}-\d{2}-\d{2}$/.test(since)) continue
    const age = days(since, on)
    if (age > expireDays) lowSignal.push({ id: r.id, file: r.rel, since, days: age })
  }

  const total = expired.length + dups.length + stale.length + superseded.length + lowSignal.length
  return { expired, duplicates: dups, stale, superseded, lowSignal, total, deletable: expired.length + dups.length, rules: rules.length, decisions: decisions.length }
}

/** Why two rules are duplicates, for the report: "similarity 0.92" or "near-identical title, similarity 0.41". @param {DuplicateItem} d */
const dupWhy = (d) => `${d.reason === 'title' ? 'near-identical title, ' : ''}similarity ${d.score.toFixed(2)}`

/** Plain-text lines for the terminal. @param {PruneReport} r @param {{ skipDeletable?: boolean }} [opts] */
export function reportLines(r, opts = {}) {
  const out = []
  const row = (/** @type {string} */ k, /** @type {string} */ v) => out.push(`${k.padEnd(10)}  ${v}`)
  if (!opts.skipDeletable) {
    for (const e of r.expired) row('expired', `${e.id} (expired ${e.expires})`)
    for (const d of r.duplicates) row('duplicate', `${d.id} duplicates ${d.keep} (${dupWhy(d)})`)
  }
  for (const s of r.stale) row('stale-ref', `${s.id}: refs "${s.ref}" ${s.reason}`)
  for (const s of r.superseded) row('superseded', `${s.id}: ${s.problem}`)
  for (const l of r.lowSignal) row('low-signal', `${l.id}: seen once, no refs, unchanged since ${l.since}`)
  return out
}

/** Markdown body for the weekly review issue. Ids and paths only, never rule text. @param {PruneReport} r @param {string} on */
export function issueBody(r, on = today()) {
  const lines = [`Weekly review of the team context in \`.agentlore/\`, generated by \`agentlore prune --issue\` on ${on}.`, '']
  if (!r.total) {
    lines.push(`Nothing to prune this week (${plural(r.rules, 'rule')}, ${plural(r.decisions, 'decision')}).`)
    return lines.join('\n') + '\n'
  }
  /** @param {string} title @param {string[]} items */
  const section = (title, items) => { if (items.length) lines.push(`**${title}**`, ...items.map((i) => `- ${i}`), '') }
  section('Expired rules (no longer compiled; delete them or renew `expires`)', r.expired.map((e) => `\`${e.id}\` expired ${e.expires} (${e.file})`))
  section('Duplicates (prune keeps the rule seen by more developers)', r.duplicates.map((d) => `\`${d.id}\` duplicates \`${d.keep}\` (${dupWhy(d)})`))
  section('Stale refs (the rule depends on a file or symbol that is gone)', r.stale.map((s) => `\`${s.id}\`: refs \`${s.ref}\` ${s.reason}`))
  section('Superseded decisions still in use', r.superseded.map((s) => `\`${s.id}\`: ${s.problem}`))
  section('Low-signal rules (seen once, no refs, not updated in a long time)', r.lowSignal.map((l) => `\`${l.id}\`: unchanged since ${l.since} (${l.days} days)`))
  if (r.deletable) lines.push(`To delete the ${plural(r.deletable, 'expired or duplicate rule')}: run \`npx ${PACKAGE} prune --write --in-place\` and open a pull request.`)
  return lines.join('\n').trimEnd() + '\n'
}

/**
 * Opens or updates the single open review issue with gh. Skips when gh or a token is missing.
 * @param {string} root @param {PruneReport} r @param {string} body
 * @returns {{ status: 'created'|'updated'|'skipped'|'failed', reason?: string, number?: number, url?: string }}
 */
export function postIssue(root, r, body) {
  if (!process.env.GH_TOKEN && !process.env.GITHUB_TOKEN) return { status: 'skipped', reason: 'GH_TOKEN is not set' }
  if (!which('gh')) return { status: 'skipped', reason: 'gh is not installed' }
  const list = exec('gh', ['issue', 'list', '--search', `${ISSUE_TITLE} in:title`, '--state', 'open', '--json', 'number,title,url', '--limit', '20'], { cwd: root })
  if (list.code !== 0) return { status: 'failed', reason: 'gh issue list failed' }
  /** @type {Array<{ number: number, title: string, url?: string }>} */
  let issues = []
  try { issues = JSON.parse(list.stdout || '[]') } catch {}
  const existing = Array.isArray(issues) ? issues.find((i) => String(i.title).trim() === ISSUE_TITLE) : undefined
  if (existing) {
    const edit = exec('gh', ['issue', 'edit', String(existing.number), '--body-file', '-'], { cwd: root, input: body })
    return edit.code === 0 ? { status: 'updated', number: existing.number, url: existing.url } : { status: 'failed', reason: 'gh issue edit failed' }
  }
  if (!r.total) return { status: 'skipped', reason: 'nothing to report and no open review issue' }
  const create = exec('gh', ['issue', 'create', '--title', ISSUE_TITLE, '--body-file', '-'], { cwd: root, input: body })
  if (create.code !== 0) return { status: 'failed', reason: 'gh issue create failed' }
  return { status: 'created', url: create.stdout.trim().split('\n').pop() }
}

/**
 * Deletes expired and duplicate rule files, with their confirmations, and recompiles every target.
 * @param {string} root @param {any} config @param {PruneReport} r
 */
export function pruneInPlace(root, config, r) {
  const { rules } = loadDocs(root)
  const byRel = new Map(rules.map((x) => [x.rel, x]))
  const deleted = []
  /** @param {import('../model.js').Item} doc */
  const remove = (doc) => {
    rmSync(doc.file, { force: true })
    removeConfirmations(root, 'rule', doc)
  }
  for (const e of r.expired) { const doc = byRel.get(e.file); if (doc) { remove(doc); deleted.push({ id: e.id, file: e.file, reason: 'expired' }) } }
  for (const d of r.duplicates) { const doc = byRel.get(d.file); if (doc && existsSync(doc.file)) { remove(doc); deleted.push({ id: d.id, file: d.file, reason: `duplicate of ${d.keep}` }) } }
  const compiled = deleted.length ? compile(root, config).written : []
  return { deleted, compiled }
}

/** PR body for `prune --pr`: ids and paths only. @param {Array<{ id: string, file: string, reason: string }>} deleted */
export function prunePrBody(deleted) {
  return [
    `\`agentlore prune --pr\` deletes ${plural(deleted.length, 'expired or duplicate rule')} from \`.agentlore/\`. The agent instruction files are regenerated after the merge.`,
    '',
    '| Rule | Why | File |',
    '|---|---|---|',
    ...deleted.map((d) => `| \`${d.id}\` | ${d.reason} | \`${d.file}\` |`),
    '',
    '**Merge = approve.** To keep a rule, restore its file in this PR (or renew its `expires`).',
  ].join('\n')
}

/**
 * --pr: deletes expired and duplicate rules on a branch and opens a PR, through the same temporary-worktree machinery
 * as promote. The rules are judged on origin/<base>, not on the local checkout, which is never touched.
 * @param {any} ctx @returns {Promise<number>}
 */
async function prunePr(ctx) {
  const git = await import('../git.js')
  const { loadConfig } = await import('../config.js')
  const on = today()
  const cfg = ctx.config?.promote || {}
  const prefix = String(cfg.branchPrefix ?? 'agentlore/')
  const gh = Boolean(git.originUrl(ctx.root)) && git.hasGh()
  // An open prune PR is reused: its branch already has the earlier deletions, so only new ones are added.
  const open = gh ? git.findOpenPr(ctx.root, prefix, 'prune') : null
  /** @type {Array<{ id: string, file: string, reason: string }>} */
  let deleted = []
  const r = await git.withTempWorktree(ctx.root, ctx.config, git.newBranchName(prefix, 'prune'), (wt, info) => {
    const wcfg = loadConfig(wt)
    const report = pruneReport(wt, wcfg, { on })
    if (!report.deletable) return null
    deleted = pruneInPlace(wt, wcfg, report).deleted
    if (!deleted.length) return null
    const message = `agentlore: prune ${plural(deleted.length, 'rule')}`
    return {
      message,
      title: info.open ? (w, base) => `agentlore: prune ${plural(git.countChanged(w, `refs/remotes/origin/${base}`, 'HEAD', ['.agentlore/rules']) || deleted.length, 'rule')}` : message,
      body: prunePrBody(deleted),
      comment: info.open ? prunePrBody(deleted) : undefined,
    }
  }, { open, gh, draft: cfg.draft !== false, labels: asList(cfg.labels).filter(Boolean) })
  if (ctx.json) ctx.emit({ ...r, deleted })
  if (r.status === 'error') { ctx.err(`agentlore prune: ${r.error}`); return 2 }
  for (const d of deleted) ctx.out(`${'deleted'.padEnd(10)}  ${d.id} (${d.reason})`)
  if (r.status === 'none') ctx.out('agentlore prune: nothing to delete')
  else if (r.status === 'created') ctx.out(`agentlore prune: opened a PR deleting ${plural(deleted.length, 'rule')}: ${r.prUrl}`)
  else if (r.status === 'updated') ctx.out(`agentlore prune: added ${plural(deleted.length, 'deletion')} to ${r.prUrl}`)
  else if (r.status === 'pushed') ctx.out(`agentlore prune: pushed the branch ${r.branch}${r.compareUrl ? `; open a PR: ${r.compareUrl}` : ''}`)
  else if (r.status === 'local') ctx.out(`agentlore prune: no origin remote; committed the deletions to the local branch ${r.branch}`)
  return 0
}

/** @param {string[]} args @param {any} ctx @returns {Promise<number>} */
export async function run(args, ctx) {
  const f = ctx.flags || {}
  if (!existsSync(ctxDir(ctx.root))) {
    ctx.err('agentlore prune: no .agentlore/ in this repository; run agentlore init first')
    return 2
  }
  const inPlace = Boolean(f['in-place'])
  const pr = Boolean(f.pr) || (Boolean(f.write) && !inPlace)
  if (pr && inPlace) { ctx.err('agentlore prune: use either --pr or --in-place'); return 2 }
  if (pr) return prunePr(ctx)
  const on = today()
  const report = pruneReport(ctx.root, ctx.config, { on })
  /** @type {Record<string, any>} */
  const result = { ...report }
  let code = 0

  if (f.issue) {
    const body = issueBody(report, on)
    const posted = postIssue(ctx.root, report, body)
    result.issue = posted
    if (posted.status === 'failed') { ctx.err(`agentlore prune: ${posted.reason}`); code = 2 }
    if (posted.status === 'skipped' || posted.status === 'failed') {
      // No GitHub access: the report goes to stdout so the CI log still has it.
      if (!ctx.json && !ctx.quiet) process.stdout.write(body)
    } else {
      ctx.out(`agentlore prune: ${posted.status} issue ${posted.number ? `#${posted.number}` : posted.url ?? ''} (${plural(report.total, 'item')})`.replace(/ +\(/, ' ('))
    }
  }

  if (inPlace) {
    const { deleted, compiled } = pruneInPlace(ctx.root, ctx.config, report)
    result.deleted = deleted
    result.compiled = compiled
    for (const d of deleted) ctx.out(`${'deleted'.padEnd(10)}  ${d.id} (${d.reason})`)
    if (!f.issue) for (const line of reportLines(report, { skipDeletable: true })) ctx.out(line)
    ctx.out(deleted.length
      ? `agentlore prune: deleted ${plural(deleted.length, 'rule')}${compiled.length ? `; recompiled ${compiled.join(', ')}` : ''}`
      : 'agentlore prune: nothing to delete')
  } else if (!f.issue) {
    for (const line of reportLines(report)) ctx.out(line)
    ctx.out(report.total
      ? `agentlore prune: ${plural(report.total, 'item')} to review${report.deletable ? `; agentlore prune --write --in-place deletes ${plural(report.deletable, 'rule')}` : ''}`
      : `agentlore prune: nothing to prune (${plural(report.rules, 'rule')}, ${plural(report.decisions, 'decision')})`)
  }

  if (ctx.json) ctx.emit(result)
  return code
}
