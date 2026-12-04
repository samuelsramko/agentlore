// The CI side of "agentlore PRs carry only .agentlore/": `compile --check --base` on pull requests and `compile --pr`
// after a merge. Origin is a local bare repo; `gh` is the fake from loop-helpers.js.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { candidate, cli, ghPrs, git, isolate, makeRepo, remoteBranches } from './loop-helpers.js'
import { addCandidate } from '../src/inbox.js'

const { base } = isolate('compile-pr')

let n = 0
/** A clone of origin, reachable as https://github.com/acme/app.git like the developer's. @param {string} dir @param {string} bare @param {string[]} [extra] */
function clone(dir, bare, extra = []) {
  const to = join(dir, `clone-${++n}`)
  git(['clone', '-q', ...extra, `file://${bare}`, to], dir)
  git(['config', 'remote.origin.url', 'https://github.com/acme/app.git'], to)
  git(['config', `url.file://${bare}.insteadOf`, 'https://github.com/acme/app.git'], to)
  return to
}

/** Commits a change straight to origin's main (a merged pull request). @param {string} dir @param {string} bare @param {(wt: string) => void} change */
function onMain(dir, bare, change) {
  const w = clone(dir, bare)
  change(w)
  git(['add', '-A'], w)
  git(['commit', '-q', '-m', 'a merged pull request'], w)
  git(['push', '-q', 'origin', 'HEAD:main'], w)
}

/** Merges `branch` into origin's main with a merge commit, as the merge button does. @param {string} dir @param {string} bare @param {string} branch */
function merge(dir, bare, branch) {
  const w = clone(dir, bare)
  git(['merge', '-q', '--no-ff', '--no-edit', `origin/${branch}`], w)
  git(['push', '-q', 'origin', 'HEAD:main'], w)
}

/** GitHub's checkout of a pull request: main merged with the PR branch (HEAD^1 is the base). @param {string} dir @param {string} bare @param {string} branch */
function prCheckout(dir, bare, branch) {
  const w = clone(dir, bare)
  git(['merge', '-q', '--no-ff', '--no-edit', `origin/${branch}`], w)
  return w
}

const rule = (/** @type {string} */ id, /** @type {string} */ title, body = '') => `---\nid: ${id}\ntitle: ${title}\nstatus: approved\nscope: ["**"]\n---\n${body}\n`

test('compile --pr keeps one PR with only the generated files: opened, rebuilt after the next merge, closed when current', () => {
  const { dir, root, bare, env } = makeRepo(base)
  addCandidate(root, candidate('Run the linter before committing', 'Run pnpm lint before every commit.'))
  assert.equal(cli(['promote'], { cwd: root, env }).status, 0)
  merge(dir, bare, String(remoteBranches(bare).find((b) => b.startsWith('agentlore/alice-'))))
  const mainAfterMerge = git(['rev-parse', 'main'], bare)

  // the CI checkout of the push to main: shallow, like actions/checkout
  const ci = clone(dir, bare, ['--depth=1'])
  const ciHead = git(['rev-parse', 'HEAD'], ci)
  let r = cli(['compile', '--pr'], { cwd: ci, env })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /^agentlore: opened https:\/\/github\.com\/acme\/app\/pull\/2 with the regenerated files \(CLAUDE\.md, AGENTS\.md\)$/m)
  assert.equal(git(['rev-parse', 'main'], bare), mainAfterMerge, 'main is never pushed to')
  assert.deepEqual(git(['diff', '--name-only', 'main...agentlore/compile'], bare).split('\n'), ['AGENTS.md', 'CLAUDE.md'])
  assert.match(git(['show', 'agentlore/compile:CLAUDE.md'], bare), /Run the linter before committing/)
  let pr = ghPrs(env).find((p) => p.headRefName === 'agentlore/compile')
  assert.equal(pr.draft, false)
  assert.equal(pr.baseRefName, 'main')
  assert.equal(pr.title, 'agentlore: update the agent instruction files')
  assert.match(pr.body, /regenerated the agent instruction files from `\.agentlore\/`: `CLAUDE\.md`, `AGENTS\.md`\./)
  assert.match(pr.body, /2 rules and 1 decision/)
  assert.match(pr.body, /\*\*Merge it as it is\.\*\*/)
  assert.equal(git(['status', '--porcelain'], ci), '')
  assert.equal(git(['rev-parse', 'HEAD'], ci), ciHead)

  r = cli(['compile', '--pr'], { cwd: ci, env })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /pull\/2 already has the regenerated files/)

  // a human PR edits .agentlore/ without compiling and merges: the same branch is rebuilt from main, the same PR updated
  onMain(dir, bare, (w) => writeFileSync(join(w, '.agentlore', 'rules', 'small-prs.md'), rule('small-prs', 'Keep pull requests small')))
  r = cli(['compile', '--pr'], { cwd: ci, env })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /updated https:\/\/github\.com\/acme\/app\/pull\/2/)
  assert.equal(ghPrs(env).filter((p) => p.headRefName === 'agentlore/compile').length, 1)
  assert.match(git(['show', 'agentlore/compile:CLAUDE.md'], bare), /Keep pull requests small/)
  assert.equal(git(['rev-list', '--count', 'main..agentlore/compile'], bare), '1')
  assert.equal(git(['merge-tree', '--write-tree', 'main', 'agentlore/compile'], bare).split('\n').length, 1, 'mergeable')

  // the PR merges; main is current, so an open PR for the branch is closed and nothing else happens
  merge(dir, bare, 'agentlore/compile')
  r = cli(['compile', '--pr'], { cwd: ci, env })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /the instruction files on main are up to date; closed https:\/\/github\.com\/acme\/app\/pull\/2/)
  pr = ghPrs(env).find((p) => p.headRefName === 'agentlore/compile')
  assert.equal(pr.state, 'closed')
  r = cli(['compile', '--pr'], { cwd: ci, env })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /^agentlore: the instruction files on main are up to date$/m)
  assert.equal(ghPrs(env).length, 2)
  assert.equal(git(['status', '--porcelain'], ci), '')
})

test('compile --pr renumbers a shared decision number by history, even when the generated files are current', () => {
  const { dir, bare, env } = makeRepo(base)
  // two merges each brought a decision 0002 (proposed, so neither is rendered); zebra reached main first
  const dec = (/** @type {string} */ title) => `---\nid: "0002"\ntitle: ${title}\nstatus: proposed\n---\n## Decision\n${title}.\n`
  onMain(dir, bare, (w) => writeFileSync(join(w, '.agentlore', 'decisions', '0002-zebra.md'), dec('Zebra')))
  onMain(dir, bare, (w) => writeFileSync(join(w, 'README.md'), '# app\n\nMore.\n'))
  onMain(dir, bare, (w) => writeFileSync(join(w, '.agentlore', 'decisions', '0002-apple.md'), dec('Apple')))
  // 120 more merges before the compile job runs: the first 100 commits it fetches do not reach the clash
  const busy = clone(dir, bare)
  for (let i = 0; i < 120; i++) git(['commit', '-q', '--allow-empty', '-m', `merge ${i}`], busy)
  git(['push', '-q', 'origin', 'HEAD:main'], busy)
  const ci = clone(dir, bare, ['--depth=1']) // the CI checkout has one commit; compile --pr fetches more history
  const r = cli(['compile', '--pr', '--json'], { cwd: ci, env })
  assert.equal(r.status, 0, r.stderr)
  const j = JSON.parse(r.stdout)
  assert.equal(j.status, 'created')
  assert.deepEqual(j.files, [])
  assert.deepEqual(j.renumbered, [{ id: '0002', newId: '0003', from: '.agentlore/decisions/0002-apple.md', to: '.agentlore/decisions/0003-apple.md', tie: false }])
  assert.deepEqual(git(['diff', '--name-only', '--no-renames', 'main...agentlore/compile'], bare).split('\n'),
    ['.agentlore/decisions/0002-apple.md', '.agentlore/decisions/0003-apple.md'])
  assert.equal(git(['log', '-1', '--format=%s', 'agentlore/compile'], bare), 'agentlore: regenerate the agent instruction files; renumber 0002-apple.md to 0003')
  const pr = ghPrs(env).find((p) => p.headRefName === 'agentlore/compile')
  assert.match(pr.body, /^agentlore renumbered decisions in `\.agentlore\/decisions\/`; the agent instruction files were already up to date\./)
  assert.equal(git(['status', '--porcelain'], ci), '')
  // after the merge, nothing is left to do
  merge(dir, bare, 'agentlore/compile')
  const after = cli(['compile', '--pr'], { cwd: ci, env })
  assert.equal(after.status, 0, after.stderr)
  assert.match(after.stdout, /up to date; closed https:\/\/github\.com\/acme\/app\/pull\/1/)
  assert.doesNotMatch(after.stdout, /renumbered/)
})

test('compile --pr when GitHub Actions may not open PRs: the branch is pushed, the fix is printed, exit 2', () => {
  const { dir, bare, env } = makeRepo(base)
  onMain(dir, bare, (w) => writeFileSync(join(w, '.agentlore', 'rules', 'small-prs.md'), rule('small-prs', 'Keep pull requests small')))
  const ci = clone(dir, bare, ['--depth=1'])
  const r = cli(['compile', '--pr'], { cwd: ci, env: { ...env, FAKE_GH_NO_ACTIONS_PR: '1' } })
  assert.equal(r.status, 2)
  assert.match(r.stdout, /pushed the regenerated files \(CLAUDE\.md, AGENTS\.md\) to the branch agentlore\/compile/)
  assert.match(r.stdout, /open a PR: https:\/\/github\.com\/acme\/app\/compare\/main\.\.\.agentlore\/compile\?expand=1/)
  assert.match(r.stderr, /not permitted to create or approve pull requests/)
  assert.match(r.stderr, /"Allow GitHub Actions to create and approve pull requests"\), or set an AGENTLORE_TOKEN secret/)
  assert.ok(remoteBranches(bare).includes('agentlore/compile'))
  // once allowed, the next run opens the PR for the branch already pushed
  const again = cli(['compile', '--pr'], { cwd: ci, env })
  assert.equal(again.status, 0, again.stderr)
  assert.match(again.stdout, /opened https:\/\/github\.com\/acme\/app\/pull\/1/)
})

test('compile --pr without a remote or without .agentlore/ on origin is an error', () => {
  const { root } = makeRepo(base, { remote: false })
  const r = cli(['compile', '--pr'], { cwd: root })
  assert.equal(r.status, 2)
  assert.match(r.stderr, /no origin remote; run agentlore compile and commit the result instead/)
  assert.equal(cli(['compile', '--pr', '--check'], { cwd: root }).status, 2)
})

test('compile --check --base: reviewer edits in an agentlore PR stay green; a hand-edited block fails', () => {
  const { dir, root, bare, env } = makeRepo(base)
  addCandidate(root, candidate('Run the linter before committing', 'Run pnpm lint before every commit.'))
  addCandidate(root, candidate('Keep migrations reversible', 'Every database migration needs a working down step.'))
  assert.equal(cli(['promote'], { cwd: root, env }).status, 0)
  const branch = String(remoteBranches(bare).find((b) => b.startsWith('agentlore/alice-')))

  let ci = prCheckout(dir, bare, branch)
  let r = cli(['compile', '--check', '--base', 'HEAD^1'], { cwd: ci, env })
  assert.equal(r.status, 0, r.stdout)
  assert.match(r.stdout, /^behind \.agentlore\/ but unchanged from HEAD\^1, so they are regenerated after the merge: CLAUDE\.md, AGENTS\.md$/m)
  assert.equal(cli(['compile', '--check'], { cwd: ci, env }).status, 1, 'the strict check would fail')

  // a reviewer deletes one rule, rewords another and sets decision 0001 to proposed, in the web UI
  const rev = clone(dir, bare)
  git(['checkout', '-q', branch], rev)
  rmSync(join(rev, '.agentlore', 'rules', 'keep-migrations-reversible.md'))
  const f = join(rev, '.agentlore', 'rules', 'run-the-linter-before-committing.md')
  writeFileSync(f, readFileSync(f, 'utf8').replace('Run pnpm lint before every commit.', 'Run pnpm lint before you push.'))
  const d = join(rev, '.agentlore', 'decisions', '0001-payments-go-through-the-ledger-service.md')
  writeFileSync(d, readFileSync(d, 'utf8').replace('status: accepted', 'status: proposed'))
  git(['commit', '-q', '-am', 'review edits'], rev)
  git(['push', '-q', 'origin', branch], rev)
  ci = prCheckout(dir, bare, branch)
  r = cli(['compile', '--check', '--base', 'HEAD^1'], { cwd: ci, env })
  assert.equal(r.status, 0, r.stdout)
  assert.match(r.stdout, /regenerated after the merge: CLAUDE\.md, AGENTS\.md/)
  assert.match(r.stdout, /^1 proposed decision is not active; set status: accepted to compile it$/m)
  assert.equal(cli(['lint'], { cwd: ci, env }).status, 0)

  // text outside the markers may change
  writeFileSync(join(ci, 'CLAUDE.md'), readFileSync(join(ci, 'CLAUDE.md'), 'utf8') + '\nMore notes.\n')
  assert.equal(cli(['compile', '--check', '--base', 'HEAD^1'], { cwd: ci, env }).status, 0)
  // the block itself may not
  writeFileSync(join(ci, 'AGENTS.md'), readFileSync(join(ci, 'AGENTS.md'), 'utf8').replace('Use pnpm', 'Use yarn'))
  r = cli(['compile', '--check', '--base', 'HEAD^1', '--json'], { cwd: ci, env })
  assert.equal(r.status, 1)
  const j = JSON.parse(r.stdout)
  assert.deepEqual([j.behind, j.edited], [['CLAUDE.md'], ['AGENTS.md']])
  r = cli(['compile', '--check', '--base', 'HEAD^1'], { cwd: ci, env })
  assert.match(r.stdout, /^edited by hand: AGENTS\.md$/m)
  assert.match(r.stdout, /change \.agentlore\/ instead, or run agentlore compile and commit the result/)
  // a branch that ran compile is current
  assert.equal(cli(['compile'], { cwd: ci, env }).status, 0)
  assert.match(cli(['compile', '--check', '--base', 'HEAD^1'], { cwd: ci, env }).stdout, /^up to date$/m)
})

test('compile --check --base: a base that is not in the clone is an environment error', () => {
  const { root, env } = makeRepo(base)
  const r = cli(['compile', '--check', '--base', 'f'.repeat(40)], { cwd: root, env })
  assert.equal(r.status, 2)
  assert.match(r.stderr, /is not a commit in this clone; in CI, check out with fetch-depth: 2/)
  const alone = cli(['compile', '--base', 'HEAD'], { cwd: root, env })
  assert.equal(alone.status, 2)
  assert.match(alone.stderr, /--base works with --check/)
  assert.match(cli(['compile', '--check', '--base'], { cwd: root, env }).stderr, /--base needs a value/)
})

test('promote --verbose and compile --base/--pr pass the CLI flag allowlist; typos do not', () => {
  const { root, env } = makeRepo(base)
  assert.equal(cli(['promote', '--dry-run', '--verbose'], { cwd: root, env }).status, 0)
  assert.equal(cli(['compile', '--check', '--base', 'HEAD'], { cwd: root, env }).status, 0)
  const typo = cli(['compile', '--prr'], { cwd: root, env })
  assert.equal(typo.status, 2)
  assert.match(typo.stderr, /unknown flag --prr/)
  assert.match(cli(['compile', '--help'], { cwd: root, env }).stdout, /--pr {11}compile origin\/<base>/)
})
