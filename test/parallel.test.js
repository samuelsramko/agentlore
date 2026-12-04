// Two developers' agentlore pull requests open at the same time: each adds the next decision number and both confirm
// the same rule. Both must pass the CI check on their merge result and merge without a conflict, in either order; after
// the compile job's PR merges, main has unique decision ids and the rule's `seen` counts both developers.
// Origin is a local bare repo; `gh` is the fake from loop-helpers.js; "GitHub" is simulated with plain git.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { candidate, cli, ghPrs, git, isolate, makeRepo, remoteBranches } from './loop-helpers.js'
import { addCandidate } from '../src/inbox.js'
import { loadDocs } from '../src/checks/index.js'
import { authorsOf, seenOf } from '../src/model.js'
import { slugify } from '../src/util.js'

const { base } = isolate('parallel')

let n = 0
/** A clone of origin reachable as https://github.com/acme/app.git. @param {string} dir @param {string} bare @param {string[]} [extra] */
function clone(dir, bare, extra = []) {
  const to = join(dir, `clone-${++n}`)
  git(['clone', '-q', ...extra, `file://${bare}`, to], dir)
  git(['config', 'remote.origin.url', 'https://github.com/acme/app.git'], to)
  git(['config', `url.file://${bare}.insteadOf`, 'https://github.com/acme/app.git'], to)
  return to
}

/** A developer's own clone: promote takes the author from git user.name. @param {string} dir @param {string} bare @param {string} name */
function developer(dir, bare, name) {
  const root = clone(dir, bare)
  git(['config', 'user.name', name], root)
  git(['config', 'user.email', `${slugify(name)}@example.com`], root)
  return root
}

/** The open agentlore PR branch of one developer. @param {string} bare @param {string} name */
const branchOf = (bare, name) => {
  const b = remoteBranches(bare).find((x) => x.startsWith(`agentlore/${slugify(name)}-`))
  assert.ok(b, `no branch for ${name}`)
  return String(b)
}

/**
 * What the workflow's check job runs on a pull request: GitHub checks out the merge result (main merged with the PR
 * branch, HEAD^1 = main), then `lint` and `compile --check --base HEAD^1`. Both must pass.
 * @param {string} dir @param {string} bare @param {string} branch @param {Record<string, string>} env
 */
function ciCheck(dir, bare, branch, env) {
  const w = clone(dir, bare, ['--depth=2'])
  git(['fetch', '-q', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`], w)
  git(['merge', '-q', '--no-ff', '--no-edit', `origin/${branch}`], w) // throws on a conflict
  const lint = cli(['lint'], { cwd: w, env })
  assert.equal(lint.status, 0, `lint on the merge result of ${branch}:\n${lint.stdout}${lint.stderr}`)
  const check = cli(['compile', '--check', '--base', 'HEAD^1'], { cwd: w, env })
  assert.equal(check.status, 0, `compile --check --base HEAD^1 on the merge result of ${branch}:\n${check.stdout}${check.stderr}`)
  return { lint: lint.stdout, check: check.stdout }
}

/**
 * The merge button: main merged with the PR branch (a merge commit), the branch deleted, the PR closed.
 * @param {string} dir @param {string} bare @param {string} branch @param {Record<string, string>} env
 */
function mergePr(dir, bare, branch, env) {
  const w = clone(dir, bare)
  git(['merge', '-q', '--no-ff', '--no-edit', `origin/${branch}`], w)
  git(['push', '-q', 'origin', 'HEAD:main'], w)
  git(['branch', '-q', '-D', branch], bare)
  const prs = ghPrs(env).map((p) => (p.headRefName === branch ? { ...p, state: 'closed' } : p))
  writeFileSync(env.FAKE_GH_STATE, JSON.stringify(prs))
}

/** The workflow's compile job after a push to main: `compile --pr` in a fresh shallow checkout. @param {string} dir @param {string} bare @param {Record<string, string>} env */
function compileJob(dir, bare, env) {
  const ci = clone(dir, bare, ['--depth=1'])
  const r = cli(['compile', '--pr'], { cwd: ci, env })
  assert.equal(r.status, 0, r.stderr)
  return r.stdout
}

/** The decisions on origin's main: file name -> id. @param {string} dir @param {string} bare */
function decisionsOnMain(dir, bare) {
  const w = clone(dir, bare)
  const docs = loadDocs(w)
  return { w, docs, ids: Object.fromEntries(docs.decisions.map((d) => [d.rel.split('/').pop(), String(d.data.id)])) }
}

// Capture writes each candidate with the developer's git user.name as its author (the helper's default is Alice).
const ALICE = 'Alice Example'
const CAROL = 'Carol Example'

test('two developers in parallel: both add decision 0002 and confirm the same rule; CI stays green, main ends unique', () => {
  const { dir, bare, env } = makeRepo(base) // main: rule use-pnpm (seen 1, authors [bob]) and decision 0001
  const alice = developer(dir, bare, ALICE)
  const carol = developer(dir, bare, CAROL)

  // --- round 1: both PRs branch from the same main and merge Alice first ---
  addCandidate(alice, candidate('Feature flags live in the flag service', 'Create every feature flag in the flag service.', { kind: 'decision' }))
  addCandidate(alice, candidate('Use pnpm, not npm', 'Use pnpm for every install and every script.'))
  addCandidate(carol, candidate('Emails go through the mail queue', 'Send every email through the mail queue.', { kind: 'decision', author: CAROL }))
  addCandidate(carol, candidate('Use pnpm, not npm', 'Use pnpm for every install and every single script.', { author: CAROL }))
  for (const root of [alice, carol]) assert.equal(cli(['promote'], { cwd: root, env }).status, 0)
  const a1 = branchOf(bare, ALICE)
  const c1 = branchOf(bare, CAROL)
  const files = (/** @type {string} */ b) => git(['diff', '--name-only', `main...${b}`], bare).split('\n').sort()
  assert.deepEqual(files(a1), ['.agentlore/confirmations/rules/use-pnpm/alice-example.md', '.agentlore/decisions/0002-feature-flags-live-in-the-flag-service.md'])
  assert.deepEqual(files(c1), ['.agentlore/confirmations/rules/use-pnpm/carol-example.md', '.agentlore/decisions/0002-emails-go-through-the-mail-queue.md'])

  ciCheck(dir, bare, a1, env)
  ciCheck(dir, bare, c1, env)
  mergePr(dir, bare, a1, env)
  // Carol's check reruns on the new merge result: decision 0002 twice is a warning, not a failure, and no conflict
  const second = ciCheck(dir, bare, c1, env)
  assert.match(second.lint, /^warning +schema +\.agentlore\/decisions\/0002-emails-go-through-the-mail-queue\.md +decision id "0002" is also used by \.agentlore\/decisions\/0002-feature-flags-live-in-the-flag-service\.md; after the merge, the workflow's compile job/m)
  assert.match(second.lint, /agentlore lint: 0 errors, 2 warnings/)
  mergePr(dir, bare, c1, env)

  // the compile job: Carol's decision reached main later, so it gets the next free number, in the compile PR
  const mainBefore = git(['rev-parse', 'main'], bare)
  const out = compileJob(dir, bare, env)
  assert.match(out, /^agentlore: renumbered decision 0002 0002-emails-go-through-the-mail-queue\.md is now 0003 \(0003-emails-go-through-the-mail-queue\.md\): it reached main after another decision with that number$/m)
  assert.match(out, /^agentlore: opened https:\/\/github\.com\/acme\/app\/pull\/3 with the regenerated files \(CLAUDE\.md, AGENTS\.md, 1 renumbered decision\)$/m)
  assert.equal(git(['rev-parse', 'main'], bare), mainBefore, 'main is never pushed to')
  const changed = git(['diff', '--name-status', '-M', 'main...agentlore/compile'], bare).split('\n').map((l) => l.replace(/^R\d+/, 'R')).sort()
  assert.deepEqual(changed, [
    'M\tAGENTS.md', 'M\tCLAUDE.md',
    'R\t.agentlore/decisions/0002-emails-go-through-the-mail-queue.md\t.agentlore/decisions/0003-emails-go-through-the-mail-queue.md',
  ].sort())
  const renamed = git(['show', 'agentlore/compile:.agentlore/decisions/0003-emails-go-through-the-mail-queue.md'], bare)
  assert.match(renamed, /^id: "0003"$/m)
  assert.match(git(['show', 'agentlore/compile:CLAUDE.md'], bare), /- 0003 Emails go through the mail queue: Send every email through the mail queue\. \(\.agentlore\/decisions\/0003-emails-go-through-the-mail-queue\.md\)/)
  const pr = ghPrs(env).find((p) => p.headRefName === 'agentlore/compile')
  assert.match(pr.body, /\*\*Renumbered 1 decision\.\*\*/)
  assert.match(pr.body, /- decision 0002 0002-emails-go-through-the-mail-queue\.md is now 0003 \(0003-emails-go-through-the-mail-queue\.md\)/)
  assert.match(pr.body, /It changes only generated files and the decision numbers above\./)
  assert.equal(compileJob(dir, bare, env).match(/already has the regenerated files/)?.length, 1, 'a rerun computes the same renumbering')

  ciCheck(dir, bare, 'agentlore/compile', env)
  mergePr(dir, bare, 'agentlore/compile', env)
  let main = decisionsOnMain(dir, bare)
  assert.deepEqual(main.ids, {
    '0001-payments-go-through-the-ledger-service.md': '0001',
    '0002-feature-flags-live-in-the-flag-service.md': '0002',
    '0003-emails-go-through-the-mail-queue.md': '0003',
  })
  const pnpm = main.docs.rules.find((r) => r.id === 'use-pnpm')
  assert.equal(seenOf(pnpm), 3)
  assert.deepEqual(authorsOf(pnpm), ['bob', ALICE, CAROL])
  assert.deepEqual(readdirSync(join(main.w, '.agentlore', 'confirmations', 'rules', 'use-pnpm')).sort(), ['alice-example.md', 'carol-example.md'])
  assert.match(cli(['lint'], { cwd: main.w, env }).stdout, /^agentlore lint: ok \(1 rule, 3 decisions, \d+\/200 lines\)$/m)
  assert.equal(cli(['compile', '--check'], { cwd: main.w, env }).status, 0)
  assert.match(compileJob(dir, bare, env), /^agentlore: the instruction files on main are up to date$/m)

  // --- round 2: a second pair each adds decision 0004 and both confirm decision 0001; Carol merges first ---
  addCandidate(alice, candidate('Audit logs go through the audit service', 'Write every audit log through the audit service.', { kind: 'decision' }))
  addCandidate(alice, candidate('Payments go through the ledger service', 'All balance writes go through services/ledger.', { kind: 'decision' }))
  addCandidate(carol, candidate('Webhooks go through the event bus', 'Publish every webhook through the event bus.', { kind: 'decision', author: CAROL }))
  addCandidate(carol, candidate('Payments go through the ledger service', 'All balance writes go through the ledger service.', { kind: 'decision', author: CAROL }))
  for (const root of [alice, carol]) assert.equal(cli(['promote'], { cwd: root, env }).status, 0)
  const a2 = branchOf(bare, ALICE)
  const c2 = branchOf(bare, CAROL)
  assert.deepEqual(files(a2), ['.agentlore/confirmations/decisions/0001/alice-example.md', '.agentlore/decisions/0004-audit-logs-go-through-the-audit-service.md'])
  assert.deepEqual(files(c2), ['.agentlore/confirmations/decisions/0001/carol-example.md', '.agentlore/decisions/0004-webhooks-go-through-the-event-bus.md'])
  ciCheck(dir, bare, a2, env)
  ciCheck(dir, bare, c2, env)
  mergePr(dir, bare, c2, env)
  ciCheck(dir, bare, a2, env)
  mergePr(dir, bare, a2, env)

  // Alice's decision reached main later this time; a name order would have picked hers too early, history decides
  assert.match(compileJob(dir, bare, env), /renumbered decision 0004 0004-audit-logs-go-through-the-audit-service\.md is now 0005/)
  ciCheck(dir, bare, 'agentlore/compile', env)
  mergePr(dir, bare, 'agentlore/compile', env)
  main = decisionsOnMain(dir, bare)
  assert.deepEqual(Object.values(main.ids).sort(), ['0001', '0002', '0003', '0004', '0005'])
  assert.equal(main.ids['0004-webhooks-go-through-the-event-bus.md'], '0004')
  assert.equal(main.ids['0005-audit-logs-go-through-the-audit-service.md'], '0005')
  assert.deepEqual(authorsOf(main.docs.decisions.find((d) => d.data.id === '0001')), ['bob', ALICE, CAROL])
  assert.match(cli(['lint'], { cwd: main.w, env }).stdout, /^agentlore lint: ok \(1 rule, 5 decisions, \d+\/200 lines\)$/m)
  assert.equal(cli(['compile', '--check'], { cwd: main.w, env }).status, 0)
})
