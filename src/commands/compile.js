// agentlore compile: writes the team block into every target file. See SPEC.md "Compiled block content".
//
// Pull requests that change `.agentlore/` (promote's, or a reviewer's edits to them) never carry the generated files.
// Two modes keep that workable in CI:
// - `--check --base <ref>` (pull requests): a generated file this change leaves as it is on <ref> passes even when it is
//   behind `.agentlore/`; only a generated part edited by hand (or compiled from an older `.agentlore/`) fails.
// - `--pr` (after a merge): compiles origin/<base> and keeps ONE pull request, on `<branchPrefix>compile`, holding only
//   the regenerated files; it is closed again when they are current. See git.regeneratePr.
import { existsSync, lstatSync, readFileSync, readlinkSync } from 'node:fs'
import { basename, join } from 'node:path'
import { PACKAGE, SPECS, usage as usageOf } from '../cli.js'
import { compile, extractBlock, findBlock, isBlockFile } from '../compile.js'
import { hasConfig, TARGETS } from '../config.js'
import * as git from '../git.js'
import { asList } from '../model.js'
import { configFile, ctxDir } from '../paths.js'

const USAGE = usageOf('compile')
const FLAGS = new Set(['json', 'quiet', 'cwd', 'help', 'version', ...(SPECS.compile.flags || [])])

/** The fixed branch of the one pull request `--pr` keeps. @param {any} config */
export const compileBranch = (config) => `${String(config?.promote?.branchPrefix ?? 'agentlore/')}compile`

/** @param {number} n @param {string} word */
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`

/** "1 proposed decision is not active ..." ('' when there is none). @param {number} n */
export function proposedLine(n) {
  if (!n) return ''
  return `${plural(n, 'proposed decision')} ${n === 1 ? 'is' : 'are'} not active; set status: accepted to compile ${n === 1 ? 'it' : 'them'}`
}

/** A file as it is on disk, without following a symlink (its target path, as git stores it); null when missing. @param {string} root @param {string} rel */
function onDisk(root, rel) {
  const file = join(root, rel)
  try {
    if (lstatSync(file).isSymbolicLink()) return readlinkSync(file)
    return readFileSync(file, 'utf8')
  } catch { return null }
}

/**
 * Splits out-of-date files into `behind` (this change leaves them as they are on `ref`, or changes only text outside
 * the agentlore markers: they are regenerated after the merge) and `edited` (the generated part differs from both `ref`
 * and a fresh compile: edited by hand, or compiled from an older .agentlore/).
 * @param {string} root @param {string} ref @param {string[]} outOfDate
 */
export function againstBase(root, ref, outOfDate) {
  /** @type {string[]} */ const behind = []
  /** @type {string[]} */ const edited = []
  for (const rel of outOfDate) {
    const before = git.showFile(root, ref, rel)
    const now = onDisk(root, rel)
    const sameBlock = before !== null && now !== null && isBlockFile(rel) &&
      Boolean(findBlock(before)) === Boolean(findBlock(now)) && extractBlock(before) === extractBlock(now)
    ;(before === now || sameBlock ? behind : edited).push(rel)
  }
  return { behind, edited }
}

/** The rename of one renumbered decision, for output and the PR body. @param {import('../git.js').Renumbered} r */
const renumberedLine = (r) => `decision ${r.id} ${basename(r.from)} is now ${r.newId} (${basename(r.to)})`

/** Why it was this decision that got the new number. @param {import('../git.js').Renumbered} r @param {string} base */
const renumberedWhy = (r, base) => (r.tie
  ? `the history of ${base} does not show which decision with that number came first, so the older date (then the file name) kept it`
  : `it reached ${base} after another decision with that number`)

/** The body of the regenerate PR. @param {import('../git.js').Regenerated} g */
function regenerateBody(g) {
  return [
    g.files.length
      ? `agentlore regenerated the agent instruction files from \`.agentlore/\`: ${g.files.map((f) => `\`${f}\``).join(', ')}.`
      : 'agentlore renumbered decisions in `.agentlore/decisions/`; the agent instruction files were already up to date.',
    `The team context now has ${plural(g.rules, 'rule')} and ${plural(g.decisions, 'decision')} (${plural(g.lines, 'line')}).`,
    ...(g.renumbered.length ? [
      '',
      `**Renumbered ${plural(g.renumbered.length, 'decision')}.** Two pull requests open at the same time each added the next`,
      'decision number, so the base branch has two decisions with one number. The decision that reached it later gets',
      'the next free number (its file is renamed and its `id` set; nothing else changes). References to the old number',
      '(`supersedes`, `refs`, text) are not changed: check them.',
      '',
      ...g.renumbered.map((r) => `- ${renumberedLine(r)}${r.tie ? ` (${renumberedWhy(r, 'the base branch')})` : ''}`),
    ] : []),
    '',
    `**Merge it as it is.** It changes only generated files${g.renumbered.length ? ' and the decision numbers above' : ''}. agentlore rebuilds this branch from the base branch after`,
    'every merge that changes `.agentlore/`, and closes this PR when the files are current again.',
    '',
    '- To change a rule or decision, edit `.agentlore/` in another PR; edits here are replaced.',
    '- Until this merges, Claude Code sessions already get the merged rules from the agentlore SessionStart hook.',
    '  Other agents (Cursor, Copilot, Codex...) read these files, so they see the change after the merge.',
  ].join('\n')
}

/** `compile --pr`. @param {any} ctx @returns {Promise<number>} */
async function regenerate(ctx) {
  const cfg = ctx.config?.promote || {}
  const r = await git.regeneratePr(ctx.root, ctx.config, {
    branch: compileBranch(ctx.config),
    message: 'agentlore: regenerate the agent instruction files',
    title: 'agentlore: update the agent instruction files',
    labels: asList(cfg.labels).filter(Boolean),
    closeComment: 'The agent instruction files on the base branch are up to date again, so this PR is no longer needed. (agentlore)',
    body: regenerateBody,
  })
  ctx.emit(r)
  const files = [...r.files, ...(r.renumbered.length ? [`${plural(r.renumbered.length, 'renumbered decision')}`] : [])].join(', ')
  if (r.status !== 'error') for (const n of r.renumbered) ctx.out(`agentlore: renumbered ${renumberedLine(n)}: ${renumberedWhy(n, r.base)}`)
  switch (r.status) {
    case 'current': ctx.out(`agentlore: the instruction files on ${r.base} are up to date`); return 0
    case 'closed': ctx.out(`agentlore: the instruction files on ${r.base} are up to date; closed ${r.prUrl}`); return 0
    case 'unchanged': ctx.out(`agentlore: ${r.prUrl} already has the regenerated files (${files})`); return 0
    case 'created': ctx.out(`agentlore: opened ${r.prUrl} with the regenerated files (${files})`); return 0
    case 'updated': ctx.out(`agentlore: updated ${r.prUrl} with the regenerated files (${files})`); return 0
    case 'pushed':
      ctx.out(`agentlore: pushed the regenerated files (${files}) to the branch ${r.branch}`)
      ctx.out(r.compareUrl ? `  open a PR: ${r.compareUrl}` : '  open a PR for it on your git host')
      if (!r.error) return 0
      ctx.err(`agentlore compile: ${r.error}`)
      if (/not permitted to create/i.test(r.error)) {
        ctx.err('  allow it in Settings > Actions > General > Workflow permissions ("Allow GitHub Actions to create and approve pull requests"), or set an AGENTLORE_TOKEN secret')
      }
      return 2
    default: ctx.err(`agentlore compile: ${r.error}`); return 2
  }
}

/** @param {string[]} args @param {any} ctx @returns {Promise<number>} */
export async function run(args, ctx) {
  if (ctx.flags.help) { ctx.out(USAGE); return 0 }
  const badFlag = Object.keys(ctx.flags).find((k) => !FLAGS.has(k))
  if (badFlag || args.length) {
    ctx.err(`agentlore compile: unknown ${badFlag ? `flag --${badFlag}` : `argument "${args[0]}"`}\n\n${USAGE}`)
    return 2
  }
  const check = Boolean(ctx.flags.check)
  const base = ctx.flags.base
  /** @param {string} msg */
  const usage = (msg) => { ctx.err(`agentlore compile: ${msg}\n\n${USAGE}`); return 2 }
  if (base !== undefined && (typeof base !== 'string' || !base)) return usage('--base needs a commit, e.g. --base HEAD^1')
  if (base !== undefined && !check) return usage('--base works with --check')
  if (ctx.flags.pr && check) return usage('use either --check or --pr')

  const root = ctx.root
  if (!existsSync(ctxDir(root))) {
    ctx.err(`agentlore: no .agentlore/ in this repo; run "npx ${PACKAGE} init" first`)
    ctx.emit({ error: 'not-initialized' })
    return 2
  }
  if (existsSync(configFile(root)) && !hasConfig(root)) {
    ctx.err('agentlore: .agentlore/config.json is not valid JSON; fix it and run again')
    ctx.emit({ error: 'invalid-config' })
    return 2
  }
  if (!ctx.config.targets.length) {
    ctx.err(`agentlore: no targets in .agentlore/config.json; use some of ${TARGETS.join(', ')}`)
    ctx.emit({ error: 'no-targets' })
    return 2
  }
  if (ctx.flags.pr) return regenerate(ctx)
  if (base !== undefined && !git.revParse(root, base)) {
    ctx.err(`agentlore compile: --base ${base} is not a commit in this clone; in CI, check out with fetch-depth: 2 (or fetch the base commit first)`)
    ctx.emit({ error: 'no-base' })
    return 2
  }

  const result = compile(root, ctx.config, { check })
  for (const w of result.warnings) ctx.err(`agentlore: ${w}`)
  const proposed = proposedLine(result.proposed)

  if (check && base !== undefined) {
    const { behind, edited } = againstBase(root, base, result.outOfDate)
    ctx.emit({ check, base, upToDate: result.outOfDate.length === 0, behind, edited, ...result })
    if (!result.outOfDate.length) ctx.out('up to date')
    if (behind.length) ctx.out(`behind .agentlore/ but unchanged from ${base}, so they are regenerated after the merge: ${behind.join(', ')}`)
    for (const rel of edited) ctx.out(`edited by hand: ${rel}`)
    if (edited.length) ctx.out('the block between the agentlore markers is generated from .agentlore/: change .agentlore/ instead, or run agentlore compile and commit the result')
    if (proposed) ctx.out(proposed)
    return edited.length ? 1 : 0
  }

  ctx.emit({ check, upToDate: result.outOfDate.length === 0, ...result })
  if (check) {
    if (!result.outOfDate.length) ctx.out('up to date')
    for (const rel of result.outOfDate) ctx.out(`out of date: ${rel}`)
    if (result.outOfDate.length) ctx.out(`run agentlore compile (or npx ${PACKAGE} compile) and commit the result`)
    if (proposed) ctx.out(proposed)
    return result.outOfDate.length ? 1 : 0
  }
  if (!result.written.length) ctx.out('up to date')
  for (const rel of result.written) ctx.out(`${existsSync(join(root, rel)) ? 'updated' : 'removed'} ${rel}`)
  if (proposed) ctx.out(proposed)
  return 0
}
