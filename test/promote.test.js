import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { candidate, cli, ghCalls, ghPrs, git, isolate, makeRepo, remoteBranches } from './loop-helpers.js'
import { compile } from '../src/compile.js'
import { loadConfig } from '../src/config.js'
import { parse } from '../src/frontmatter.js'
import { acquireLock, addCandidate, listCandidates, loadState, releaseLock, saveState } from '../src/inbox.js'
import { stateDir } from '../src/paths.js'
import { compareUrl, webUrl } from '../src/git.js'
import { newBranchName, rank } from '../src/commands/promote.js'

const { base } = isolate('promote')

/** What must not change in the user's checkout. @param {string} root */
const checkout = (root) => ({
  head: git(['rev-parse', 'HEAD'], root),
  branch: git(['symbolic-ref', 'HEAD'], root),
  status: git(['status', '--porcelain', '--untracked-files=all'], root),
  branches: git(['branch', '--list'], root),
  worktrees: git(['worktree', 'list', '--porcelain'], root).split('\n').filter((l) => l.startsWith('worktree ')).length,
  stash: git(['stash', 'list'], root),
})

/** @param {string} bare @param {string} branch @param {string} path */
const showAt = (bare, branch, path) => git(['show', `${branch}:${path}`], bare)

test('promote pushes a agentlore branch and opens a draft PR without touching the checkout', () => {
  const { root, bare, env } = makeRepo(base)
  addCandidate(root, candidate('Run the linter before committing', 'Run pnpm lint before every commit; CI rejects lint errors.'))
  const before = checkout(root)
  const r = cli(['promote'], { cwd: root, env })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /opened a draft PR with 1 learning: https:\/\/github\.com\/acme\/app\/pull\/1/)
  assert.deepEqual(checkout(root), before)
  assert.equal(before.status, '')
  assert.equal(before.worktrees, 1)

  const branch = remoteBranches(bare).find((b) => b.startsWith('agentlore/'))
  assert.match(String(branch), /^agentlore\/alice-example-\d{8}-\d{4}$/)
  const rule = parse(showAt(bare, String(branch), '.agentlore/rules/run-the-linter-before-committing.md'))
  assert.equal(rule.data.status, 'approved')
  assert.equal(rule.data.seen, 1)
  assert.deepEqual(rule.data.authors, ['Alice Example'])
  assert.equal(rule.data.origin, 'claude-code memory')
  assert.match(rule.body, /Run pnpm lint before every commit/)
  assert.match(showAt(bare, String(branch), 'CLAUDE.md'), /Run the linter before committing/)
  assert.match(showAt(bare, String(branch), 'AGENTS.md'), /Run the linter before committing/)
  assert.equal(git(['log', '-1', '--format=%s', String(branch)], bare), 'agentlore: 1 learning from Alice Example')
  assert.equal(git(['rev-list', '--count', `main..${branch}`], bare), '1')

  const calls = ghCalls(env)
  const labelAt = calls.findIndex((a) => a[0] === 'label' && a[1] === 'create')
  assert.deepEqual(calls[labelAt], ['label', 'create', 'agentlore', '--color', '5319e7', '--description', 'Shared agent context from agentlore', '--force'])
  assert.ok(labelAt < calls.findIndex((a) => a[0] === 'pr' && a[1] === 'create'), 'the label is created before the PR')
  const create = calls.filter((a) => a[0] === 'pr' && a[1] === 'create')
  assert.equal(create.length, 1)
  const args = create[0]
  const val = (/** @type {string} */ k) => args[args.indexOf(k) + 1]
  assert.ok(args.includes('--draft'))
  assert.equal(val('--label'), 'agentlore')
  assert.equal(val('--head'), branch)
  assert.equal(val('--base'), 'main')
  assert.equal(val('--title'), 'agentlore: 1 learning from Alice Example')
  assert.match(val('--body'), /\| new rule \| Run the linter before committing<br>`\.agentlore\/rules\/run-the-linter-before-committing\.md` \| claude-code \| memory \|/)
  assert.match(val('--body'), /Merge = approve\. Edit or delete files in this PR to change them\./)
  assert.match(val('--body'), /"promote": \{ "auto": false \}/)

  assert.equal(listCandidates(root).length, 0)
  const state = loadState(root)
  assert.equal(state.openPr, 'https://github.com/acme/app/pull/1')
  assert.ok(state.lastPromote)
  assert.equal(state.promoted.length, 1)
  assert.deepEqual(readdirSync(stateDir(root)).filter((f) => f.startsWith('wt-')), [])
})

test('a learning that matches an existing rule increments seen and adds the author', () => {
  const { root, bare, env } = makeRepo(base)
  // not the same fingerprint as the rule, but similar enough (>= 0.8)
  addCandidate(root, candidate('Use pnpm, not npm', 'Use pnpm for every install and every script.'))
  const r = cli(['promote'], { cwd: root, env })
  assert.equal(r.status, 0, r.stderr)
  const branch = String(remoteBranches(bare).find((b) => b.startsWith('agentlore/')))
  const rule = parse(showAt(bare, branch, '.agentlore/rules/use-pnpm.md'))
  assert.equal(rule.data.seen, 2)
  assert.deepEqual(rule.data.authors, ['bob', 'Alice Example'])
  assert.equal(rule.data.created, '2026-11-01')
  assert.notEqual(rule.data.updated, '2026-11-01')
  assert.equal(git(['ls-tree', '--name-only', `${branch}:.agentlore/rules`], bare), 'use-pnpm.md')
  assert.match(r.stdout, /seen \+1 \(now 2\)/)
})

test('a decision gets the next number and lands as proposed', () => {
  const { root, bare, env } = makeRepo(base)
  addCandidate(root, candidate('Feature flags live in the flag service', 'Create every feature flag in the flag service, never as code constants.', { kind: 'decision' }))
  const r = cli(['promote'], { cwd: root, env })
  assert.equal(r.status, 0, r.stderr)
  const branch = String(remoteBranches(bare).find((b) => b.startsWith('agentlore/')))
  const d = parse(showAt(bare, branch, '.agentlore/decisions/0002-feature-flags-live-in-the-flag-service.md'))
  assert.equal(d.data.id, '0002')
  assert.equal(d.data.status, 'proposed')
  assert.deepEqual(d.data.authors, ['Alice Example'])
  assert.match(d.body, /## Decision\nCreate every feature flag in the flag service/)
  assert.doesNotMatch(showAt(bare, branch, 'CLAUDE.md'), /flag service/) // proposed decisions do not compile
  const body = ghCalls(env).find((a) => a[0] === 'pr' && a[1] === 'create')?.join(' ') || ''
  assert.match(body, /new decision \(proposed\)/)
})

test('--dry-run describes the plan and writes nothing', () => {
  const { root, bare, env } = makeRepo(base)
  addCandidate(root, candidate('Run the linter before committing', 'Run pnpm lint before every commit.'))
  const before = checkout(root)
  const stateBefore = JSON.stringify(loadState(root))
  const r = cli(['promote', '--dry-run'], { cwd: root, env })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /would promote 1 learning from Alice Example on a new branch agentlore\/alice-example-/)
  assert.match(r.stdout, /new rule\s+Run the linter before committing/)
  assert.match(r.stdout, /nothing was written/)
  const j = cli(['promote', '--dry-run', '--json'], { cwd: root, env })
  const plan = JSON.parse(j.stdout)
  assert.equal(plan.status, 'dry-run')
  assert.equal(plan.items[0].action, 'new')
  assert.deepEqual(remoteBranches(bare), ['main'])
  assert.deepEqual(checkout(root), before)
  assert.equal(listCandidates(root).length, 1)
  assert.equal(JSON.stringify(loadState(root)), stateBefore)
  assert.equal(ghCalls(env).filter((a) => a[0] === 'pr' && a[1] === 'create').length, 0)
  assert.equal(existsSync(join(root, '.agentlore', 'rules', 'run-the-linter-before-committing.md')), false)
})

test('--auto respects promote.auto and minIntervalHours, and prints nothing', () => {
  const { root, bare, env } = makeRepo(base)
  addCandidate(root, candidate('Run the linter before committing', 'Run pnpm lint before every commit.'))
  const cfgFile = join(root, '.agentlore', 'config.json')
  const original = readFileSync(cfgFile, 'utf8')

  writeFileSync(cfgFile, JSON.stringify({ ...JSON.parse(original), promote: { auto: false } }))
  let r = cli(['promote', '--auto'], { cwd: root, env })
  assert.deepEqual([r.status, r.stdout, r.stderr], [0, '', ''])
  assert.deepEqual(remoteBranches(bare), ['main'])
  writeFileSync(cfgFile, original)

  saveState(root, { ...loadState(root), lastPromote: new Date(Date.now() - 2 * 3_600_000).toISOString() })
  r = cli(['promote', '--auto'], { cwd: root, env })
  assert.deepEqual([r.status, r.stdout, r.stderr], [0, '', ''])
  assert.deepEqual(remoteBranches(bare), ['main'])
  assert.equal(listCandidates(root).length, 1)

  saveState(root, { ...loadState(root), lastPromote: new Date(Date.now() - 25 * 3_600_000).toISOString() })
  r = cli(['promote', '--auto'], { cwd: root, env })
  assert.deepEqual([r.status, r.stdout, r.stderr], [0, '', ''])
  assert.equal(remoteBranches(bare).filter((b) => b.startsWith('agentlore/')).length, 1)
  assert.equal(listCandidates(root).length, 0)
})

test('a second promote adds commits to the open PR branch instead of opening a new PR', () => {
  const { root, bare, env } = makeRepo(base)
  addCandidate(root, candidate('Run the linter before committing', 'Run pnpm lint before every commit.'))
  assert.equal(cli(['promote'], { cwd: root, env }).status, 0)
  addCandidate(root, candidate('Keep migrations reversible', 'Every database migration needs a working down step.'))
  const r = cli(['promote'], { cwd: root, env })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /added 1 learning to https:\/\/github\.com\/acme\/app\/pull\/1/)
  const branches = remoteBranches(bare).filter((b) => b.startsWith('agentlore/'))
  assert.equal(branches.length, 1)
  assert.equal(git(['rev-list', '--count', `main..${branches[0]}`], bare), '2')
  assert.ok(showAt(bare, branches[0], '.agentlore/rules/keep-migrations-reversible.md'))
  assert.ok(showAt(bare, branches[0], '.agentlore/rules/run-the-linter-before-committing.md'))
  const calls = ghCalls(env)
  assert.equal(calls.filter((a) => a[0] === 'pr' && a[1] === 'create').length, 1)
  assert.equal(ghPrs(env)[0].title, 'agentlore: 2 learnings from Alice Example')
  assert.match(String(calls.find((a) => a[1] === 'comment')?.[4]), /Keep migrations reversible/)
})

test('rank: seen across authors, then most recent, then shortest body', () => {
  /** @param {string} id @param {number} seen @param {string} at @param {string} body */
  const e = (id, seen, at, body) => ({ seen, c: /** @type {any} */ ({ fingerprint: id, capturedAt: at, body }) })
  const ranked = rank([
    e('old-long', 1, '2026-12-01T00:00:00Z', 'x'.repeat(50)),
    e('seen3', 3, '2026-11-01T00:00:00Z', 'x'),
    e('new-long', 1, '2026-12-02T00:00:00Z', 'x'.repeat(50)),
    e('new-short', 1, '2026-12-02T00:00:00Z', 'x'),
    e('seen2', 2, '2026-10-01T00:00:00Z', 'x'),
  ])
  assert.deepEqual(ranked.map((r) => r.c.fingerprint), ['seen3', 'seen2', 'new-short', 'new-long', 'old-long'])
})

test('promote.maxPerPr caps each PR; the rest waits, and a full PR gets nothing more', () => {
  const { root, bare, env } = makeRepo(base, { config: { promote: { maxPerPr: 2 } } })
  const at = (/** @type {number} */ d) => new Date(Date.UTC(2026, 11, d)).toISOString()
  addCandidate(root, candidate('Oldest learning about logs', 'Write structured logs.', { capturedAt: at(1) }))
  addCandidate(root, candidate('Newest learning about tests', 'Run the unit tests before pushing.', { capturedAt: at(3) }))
  addCandidate(root, candidate('Middle learning about docs', 'Update the docs with the code.', { capturedAt: at(2) }))
  addCandidate(root, candidate('Use pnpm, not npm', 'Use pnpm for every install and every script.', { capturedAt: at(1) })) // seen 2

  let r = cli(['promote'], { cwd: root, env })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /opened a draft PR with 2 learnings/)
  assert.match(r.stdout, /2 more stay in your inbox/)
  const branch = String(remoteBranches(bare).find((b) => b.startsWith('agentlore/')))
  const files = git(['diff', '--name-only', `main...${branch}`, '--', '.agentlore'], bare).split('\n').sort()
  assert.deepEqual(files, ['.agentlore/rules/newest-learning-about-tests.md', '.agentlore/rules/use-pnpm.md'])
  assert.deepEqual(listCandidates(root).map((c) => c.title).sort(), ['Middle learning about docs', 'Oldest learning about logs'])
  assert.match(ghPrs(env)[0].body, /\*\*2 more learnings are waiting\*\* in Alice Example's inbox\. A agentlore PR holds at most 2/)

  // the open PR is full: nothing is added, nothing leaves the inbox
  const head = git(['rev-parse', branch], bare)
  r = cli(['promote'], { cwd: root, env })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /your open PR already holds 2 of 2 learnings/)
  assert.equal(git(['rev-parse', branch], bare), head)
  assert.equal(listCandidates(root).length, 2)

  // with room for one more, the next-ranked learning is added and the body says what still waits
  writeFileSync(join(root, '.agentlore', 'config.json'), JSON.stringify({ version: 1, targets: ['claude', 'agents'], promote: { maxPerPr: 3 } }))
  r = cli(['promote'], { cwd: root, env })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /added 1 learning to/)
  assert.ok(showAt(bare, branch, '.agentlore/rules/middle-learning-about-docs.md'))
  assert.deepEqual(listCandidates(root).map((c) => c.title), ['Oldest learning about logs'])
  const pr = ghPrs(env)[0]
  assert.equal(pr.title, 'agentlore: 3 learnings from Alice Example')
  assert.match(pr.body, /\*\*1 more learning is waiting\*\*/)
  assert.equal(ghPrs(env).length, 1)
})

test('background exits at once inside a nested claude -p (AGENTLORE_NESTED)', () => {
  const { root, bare, env } = makeRepo(base)
  addCandidate(root, candidate('Run the linter before committing', 'Run pnpm lint before every commit.'))
  const r = cli(['background', '--event', 'session-end', '--cwd', root], { cwd: root, env: { ...env, AGENTLORE_NESTED: '1' } })
  assert.deepEqual([r.status, r.stdout, r.stderr], [0, '', ''])
  assert.deepEqual(remoteBranches(bare), ['main'])
  assert.equal(listCandidates(root).length, 1)
  assert.equal(existsSync(join(stateDir(root), 'log.jsonl')), false)
})

test('when pr create fails on the label, it is retried once without --label', () => {
  const { root, env } = makeRepo(base)
  addCandidate(root, candidate('Run the linter before committing', 'Run pnpm lint before every commit.'))
  const r = cli(['promote'], { cwd: root, env: { ...env, FAKE_GH_NO_LABEL: '1' } })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /opened a draft PR with 1 learning: https:\/\/github\.com\/acme\/app\/pull\/1/)
  const creates = ghCalls(env).filter((a) => a[1] === 'create' && a[0] === 'pr')
  assert.equal(creates.length, 2)
  assert.ok(creates[0].includes('--label'))
  assert.ok(!creates[1].includes('--label'))
  assert.ok(creates[1].includes('--draft'))
})

test('a reused PR branch is brought up to date with base; generated blocks are recompiled, not left conflicting', () => {
  const { root, bare, env } = makeRepo(base)
  addCandidate(root, candidate('Run the linter before committing', 'Run pnpm lint before every commit.'))
  assert.equal(cli(['promote'], { cwd: root, env }).status, 0)
  // meanwhile another agentlore PR merges into main: a new rule and its compiled block
  writeFileSync(join(root, '.agentlore', 'rules', 'small-prs.md'), '---\nid: small-prs\ntitle: Keep pull requests small\n---\n')
  compile(root, loadConfig(root))
  git(['add', '-A'], root)
  git(['commit', '-q', '-m', 'merge another agentlore PR'], root)
  git(['push', '-q', 'origin', 'main'], root)

  addCandidate(root, candidate('Keep migrations reversible', 'Every database migration needs a working down step.'))
  const r = cli(['promote'], { cwd: root, env })
  assert.equal(r.status, 0, r.stderr)
  const branch = String(remoteBranches(bare).find((b) => b.startsWith('agentlore/')))
  assert.equal(spawnSync('git', ['merge-base', '--is-ancestor', 'main', branch], { cwd: bare }).status, 0, 'the PR branch contains main')
  const claude = showAt(bare, branch, 'CLAUDE.md')
  for (const t of ['Keep pull requests small', 'Run the linter before committing', 'Keep migrations reversible', 'Use pnpm']) assert.match(claude, new RegExp(t))
  assert.doesNotMatch(claude, /^(<<<<<<<|>>>>>>>)/m)
  // the PR is mergeable: merging it into main has no conflicts
  assert.equal(git(['merge-tree', '--write-tree', 'main', branch], bare).split('\n').length, 1)
})

test('without a working gh the branch is pushed and the compare URL printed', () => {
  const { root, bare, env } = makeRepo(base)
  addCandidate(root, candidate('Run the linter before committing', 'Run pnpm lint before every commit.'))
  const r = cli(['promote'], { cwd: root, env: { ...env, FAKE_GH_FAIL: '1' } })
  assert.equal(r.status, 0, r.stderr)
  const branch = String(remoteBranches(bare).find((b) => b.startsWith('agentlore/')))
  assert.match(r.stdout, new RegExp(`open a PR: https://github\\.com/acme/app/compare/main\\.\\.\\.${branch.replace(/\//g, '\\/')}\\?expand=1`))
  assert.equal(loadState(root).openPr, '')
})

test('without a remote, promote commits to a local branch and keeps the checkout', () => {
  const { root } = makeRepo(base, { remote: false })
  addCandidate(root, candidate('Run the linter before committing', 'Run pnpm lint before every commit.'))
  const before = checkout(root)
  const r = cli(['promote'], { cwd: root })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /committed 1 learning to the local branch agentlore\/alice-example-/)
  const after = checkout(root)
  assert.deepEqual({ ...after, branches: '' }, { ...before, branches: '' })
  const local = git(['branch', '--list', 'agentlore/*', '--format=%(refname:short)'], root)
  assert.match(git(['show', `${local}:.agentlore/rules/run-the-linter-before-committing.md`], root), /status: approved/)
  // --auto never creates local branches: without a remote it waits
  addCandidate(root, candidate('Keep migrations reversible', 'Every migration needs a down step.'))
  const auto = cli(['promote', '--auto'], { cwd: root })
  assert.deepEqual([auto.status, auto.stdout, auto.stderr], [0, '', ''])
  assert.equal(listCandidates(root).length, 1)
})

test('the lock prevents concurrent runs', () => {
  const { root, bare, env } = makeRepo(base)
  addCandidate(root, candidate('Run the linter before committing', 'Run pnpm lint before every commit.'))
  assert.equal(acquireLock(root), true) // this test process holds the lock, as a running background job would
  let r = cli(['background', '--event', 'session-end', '--cwd', root], { cwd: root, env })
  assert.deepEqual([r.status, r.stdout, r.stderr], [0, '', ''])
  assert.deepEqual(remoteBranches(bare), ['main'])
  assert.equal(listCandidates(root).length, 1)
  const log = () => readFileSync(join(stateDir(root), 'log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.equal(log().at(-1).skipped, 'locked')
  r = cli(['promote'], { cwd: root, env })
  assert.equal(r.status, 2)
  assert.match(r.stderr, /in progress/)

  releaseLock(root)
  r = cli(['background', '--event', 'session-end', '--cwd', root], { cwd: root, env })
  assert.deepEqual([r.status, r.stdout, r.stderr], [0, '', ''])
  assert.equal(remoteBranches(bare).filter((b) => b.startsWith('agentlore/')).length, 1)
  const last = log().at(-1)
  assert.equal(last.event, 'session-end')
  assert.equal(last.promoted, 1)
  assert.equal(last.promote, 'created')
  assert.equal(existsSync(join(stateDir(root), 'lock')), false)
  assert.doesNotMatch(JSON.stringify(log()), /linter/) // the log never holds candidate text
})

test('status reports the inbox, the open PR and the hooks', () => {
  const { root, env } = makeRepo(base)
  mkdirSync(join(root, '.claude'), { recursive: true })
  writeFileSync(join(root, '.claude', 'settings.json'), JSON.stringify({ hooks: {
    SessionStart: [{ hooks: [{ type: 'command', command: 'npx -y agentlore@0.1.0 hook session-start', timeout: 15 }] }],
    SessionEnd: [{ hooks: [{ type: 'command', command: 'npx -y agentlore@0.1.0 hook session-end', timeout: 15 }] }],
  } }))
  addCandidate(root, candidate('Run the linter before committing', 'Run pnpm lint before every commit.'))
  addCandidate(root, candidate('Keep migrations reversible', 'Every migration needs a down step.'))
  let s = JSON.parse(cli(['status', '--json'], { cwd: root, env }).stdout)
  assert.equal(s.inbox, 2)
  assert.equal(s.openPr, null)
  assert.deepEqual(s.hooks.sessionStart, ['.claude/settings.json'])
  assert.deepEqual(s.hooks.sessionEnd, ['.claude/settings.json'])
  assert.equal(s.hooks.postCommit, false)
  assert.equal(cli(['promote'], { cwd: root, env }).status, 0)
  s = JSON.parse(cli(['status', '--json'], { cwd: root, env }).stdout)
  assert.equal(s.inbox, 0)
  assert.equal(s.openPr, 'https://github.com/acme/app/pull/1')
  assert.ok(s.nextAutoPromote)
  const text = cli(['status'], { cwd: root, env })
  assert.equal(text.status, 0)
  assert.match(text.stdout, /inbox: 0 learnings waiting; next auto-promote after/)
  // This fake gh reports no PR state, so status labels the URL as the last PR opened (test/status.test.js covers states).
  assert.match(text.stdout, /last PR opened: https:\/\/github\.com\/acme\/app\/pull\/1/)
  assert.match(text.stdout, /hooks: SessionStart \(\.claude\/settings\.json\), SessionEnd \(\.claude\/settings\.json\); git post-commit off/)
  assert.ok(text.stdout.trim().split('\n').length <= 6)
})

test('prune --pr deletes expired rules on a branch with a PR, through the same worktree machinery', () => {
  const { root, bare, env } = makeRepo(base)
  writeFileSync(join(root, '.agentlore', 'rules', 'old-flag.md'), '---\nid: old-flag\ntitle: Keep the beta flag on\nexpires: 2026-01-01\n---\nUntil the launch.\n')
  git(['add', '-A'], root)
  git(['commit', '-q', '-m', 'add a rule that has expired'], root)
  git(['push', '-q', 'origin', 'main'], root)
  const before = checkout(root)
  const r = cli(['prune', '--pr'], { cwd: root, env })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /deleted\s+old-flag \(expired\)/)
  assert.match(r.stdout, /opened a PR deleting 1 rule: https:\/\/github\.com\/acme\/app\/pull\/1/)
  assert.deepEqual(checkout(root), before)
  assert.ok(existsSync(join(root, '.agentlore', 'rules', 'old-flag.md')))
  const branch = String(remoteBranches(bare).find((b) => b.startsWith('agentlore/prune-')))
  assert.equal(git(['diff', '--name-status', `main...${branch}`, '--', '.agentlore'], bare), 'D\t.agentlore/rules/old-flag.md')
  const pr = ghPrs(env)[0]
  assert.equal(pr.title, 'agentlore: prune 1 rule')
  assert.match(pr.body, /\| `old-flag` \| expired \| `\.agentlore\/rules\/old-flag\.md` \|/)
  // a second run reuses the open prune PR, whose branch already deletes the rule: nothing new, no second PR
  const again = cli(['prune', '--pr'], { cwd: root, env })
  assert.equal(again.status, 0, again.stderr)
  assert.match(again.stdout, /nothing to delete/)
  assert.equal(ghPrs(env).length, 1)
  assert.equal(remoteBranches(bare).filter((b) => b.startsWith('agentlore/')).length, 1)
  assert.ok(existsSync(join(root, '.agentlore', 'rules', 'old-flag.md')))
})

test('branch names, web and compare URLs', () => {
  assert.equal(newBranchName('agentlore/', 'alice', new Date('2026-12-02T09:05:00Z')), 'agentlore/alice-20261202-0905')
  assert.equal(webUrl('git@github.com:acme/app.git'), 'https://github.com/acme/app')
  assert.equal(webUrl('ssh://git@github.com:22/acme/app.git'), 'https://github.com/acme/app')
  assert.equal(webUrl('https://token@github.com/acme/app.git'), 'https://github.com/acme/app')
  assert.equal(webUrl('/srv/git/app.git'), '')
  assert.equal(compareUrl('git@github.com:acme/app.git', 'main', 'agentlore/a-1'), 'https://github.com/acme/app/compare/main...agentlore/a-1?expand=1')
  assert.match(compareUrl('git@gitlab.com:acme/app.git', 'main', 'agentlore/a-1'), /^https:\/\/gitlab\.com\/acme\/app\/-\/merge_requests\/new\?/)
})
