import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const BIN = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'agentlore.js')
const sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'agentlore-prune-')))
const ENV = { HOME: join(sandbox, 'home'), AGENTLORE_HOME: join(sandbox, 'agentlore-home'), CLAUDE_CONFIG_DIR: join(sandbox, 'claude') }
Object.assign(process.env, ENV)

const { pruneReport, issueBody, ISSUE_TITLE } = await import('../src/commands/prune.js')
const { loadConfig } = await import('../src/config.js')

/** @param {string} file @param {string} text */
function put(file, text) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
}

/** A repo with one of everything prune reports. */
function repo() {
  const root = realpathSync(mkdtempSync(join(sandbox, 'repo-')))
  mkdirSync(join(root, '.git'))
  const r = (id, front, body = '') => put(join(root, '.agentlore', 'rules', `${id}.md`), `---\nid: ${id}\n${front}\n---\n${body}\n`)
  put(join(root, '.agentlore', 'config.json'), JSON.stringify({ version: 1, targets: ['claude'], prune: { expireDays: 180 } }))
  put(join(root, 'src', 'money.ts'), 'export const toMinor = 1\n')
  r('use-pnpm', 'title: Use pnpm for installs\nseen: 3\ncreated: 2026-11-01', 'Use pnpm for every install and script in this repository.')
  r('pnpm-installs', 'title: Use pnpm for installs\nseen: 1\ncreated: 2026-11-20', 'Always use pnpm for every install and script in this repository.')
  r('old-flag', 'title: Old feature flag\nexpires: 2026-01-01', 'Keep the beta flag on.')
  r('legacy', 'title: Legacy client\nrefs: ["src/legacy.ts", "src/money.ts#toMinor"]', 'Wrap the legacy client.')
  r('lonely', 'title: Name branches by ticket\nseen: 1\ncreated: 2025-01-10', 'Name branches after the ticket.')
  r('recent', 'title: Squash merge\nseen: 1\ncreated: 2026-11-30', 'Squash merge pull requests.')
  r('ledger-rule', 'title: Balances go through the ledger', 'See decision 0001 before touching balances.')
  const d = (name, front, body) => put(join(root, '.agentlore', 'decisions', `${name}.md`), `---\n${front}\n---\n${body}\n`)
  d('0001-ledger-v1', 'id: "0001"\ntitle: Ledger v1\nstatus: accepted', '## Decision\nUse ledger v1.')
  d('0002-ledger-v2', 'id: "0002"\ntitle: Ledger v2\nstatus: accepted\nsupersedes: ["0001"]', '## Decision\nUse ledger v2.')
  d('0003-queues', 'id: "0003"\ntitle: Queues\nstatus: superseded', '## Decision\nUse SQS.')
  return root
}

/** @param {string} root @param {string[]} args @param {Record<string, string|undefined>} [env] */
function cli(root, args, env = {}) {
  const e = { ...process.env, ...ENV, ...env }
  for (const [k, v] of Object.entries(env)) if (v === undefined) delete e[k]
  return spawnSync(process.execPath, [BIN, 'prune', ...args, '--cwd', root], { env: e, encoding: 'utf8' })
}

test('pruneReport: expired, duplicates, stale refs, superseded in use, low-signal', () => {
  const root = repo()
  const r = pruneReport(root, loadConfig(root), { on: '2026-12-02' })
  assert.deepEqual(r.expired.map((e) => e.id), ['old-flag'])
  assert.deepEqual(r.duplicates.map((d) => [d.id, d.keep]), [['pnpm-installs', 'use-pnpm']])
  assert.deepEqual(r.stale.map((s) => [s.id, s.ref]), [['legacy', 'src/legacy.ts']])
  assert.deepEqual(r.superseded.map((s) => s.id), ['0001'])
  assert.match(r.superseded[0].problem, /superseded by 0002 but still accepted/)
  assert.deepEqual(r.lowSignal.map((l) => l.id), ['lonely'])
  assert.equal(r.deletable, 2)
  assert.equal(r.total, 5)

  const body = issueBody(r, '2026-12-02')
  assert.match(body, /\*\*Expired rules/)
  assert.match(body, /`pnpm-installs` duplicates `use-pnpm`/)
  assert.match(body, /agentlore prune --write --in-place/)
  assert.doesNotMatch(body, /Keep the beta flag on|Wrap the legacy client/) // ids and paths only, never rule text
})

test('pruneReport: a rule with a near-identical title is a duplicate even when its body is paraphrased', () => {
  const root = repo()
  const r = (id, front, body) => put(join(root, '.agentlore', 'rules', `${id}.md`), `---\nid: ${id}\n${front}\n---\n${body}\n`)
  r('migrations-need-a-down-step', 'title: Migrations need a down step\nseen: 2\ncreated: 2026-11-01', 'Every migration must include a down step.')
  r('migrations-need-a-down-step-2', 'title: Migrations need a down step\nseen: 1\ncreated: 2026-11-25',
    'Every migration in db/migrations must have a down step that reverses it. CI runs down then up on a copy of the schema.')
  const report = pruneReport(root, loadConfig(root), { on: '2026-12-02' })
  const dup = report.duplicates.find((d) => d.id === 'migrations-need-a-down-step-2')
  assert.equal(dup?.keep, 'migrations-need-a-down-step')
  assert.equal(dup?.reason, 'title')
  assert.match(issueBody(report, '2026-12-02'), /`migrations-need-a-down-step-2` duplicates `migrations-need-a-down-step` \(near-identical title, similarity 0\.\d\d\)/)
  const out = cli(root, [])
  assert.match(out.stdout, /^duplicate {3}migrations-need-a-down-step-2 duplicates migrations-need-a-down-step \(near-identical title, similarity 0\.\d\d\)$/m)
})

test('pruneReport: a superseded decision referenced by an active rule', () => {
  const root = repo()
  put(join(root, '.agentlore', 'decisions', '0001-ledger-v1.md'), '---\nid: "0001"\ntitle: Ledger v1\nstatus: superseded\n---\n## Decision\nUse ledger v1.\n')
  const r = pruneReport(root, loadConfig(root), { on: '2026-12-02' })
  assert.deepEqual(r.superseded.map((s) => [s.id, s.referencedBy]), [['0001', ['.agentlore/rules/ledger-rule.md']]])
})

test('prune (report only) lists items and changes nothing; exit 0', () => {
  const root = repo()
  const r = cli(root, [])
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /^expired {5}old-flag \(expired 2026-01-01\)$/m)
  assert.match(r.stdout, /^duplicate {3}pnpm-installs duplicates use-pnpm/m)
  assert.match(r.stdout, /^low-signal {2}lonely: seen once, no refs/m)
  assert.match(r.stdout, /agentlore prune: 5 items to review; agentlore prune --write --in-place deletes 2 rules\n$/)
  assert.ok(existsSync(join(root, '.agentlore', 'rules', 'old-flag.md')))
})

test('prune --write --in-place deletes expired and duplicate rules, keeps the higher seen, recompiles', () => {
  const root = repo()
  const r = cli(root, ['--write', '--in-place'])
  assert.equal(r.status, 0, r.stderr)
  assert.equal(existsSync(join(root, '.agentlore', 'rules', 'old-flag.md')), false)
  assert.equal(existsSync(join(root, '.agentlore', 'rules', 'pnpm-installs.md')), false)
  assert.equal(existsSync(join(root, '.agentlore', 'rules', 'use-pnpm.md')), true)
  assert.equal(existsSync(join(root, '.agentlore', 'rules', 'lonely.md')), true) // low-signal is only reported
  assert.match(r.stdout, /deleted {5}old-flag \(expired\)/)
  assert.match(r.stdout, /deleted {5}pnpm-installs \(duplicate of use-pnpm\)/)
  assert.match(r.stdout, /agentlore prune: deleted 2 rules; recompiled CLAUDE\.md/)
  const claude = readFileSync(join(root, 'CLAUDE.md'), 'utf8')
  assert.match(claude, /Use pnpm for installs\. Use pnpm for every install/)
  assert.doesNotMatch(claude, /Always use pnpm for every install/)

  const again = cli(root, ['--in-place', '--json'])
  assert.equal(again.status, 0)
  assert.deepEqual(JSON.parse(again.stdout).deleted, [])
})

test('prune --pr never deletes from the checkout; --pr with --in-place is a usage error', () => {
  const root = repo() // not a real git repo: the branch machinery fails, cleanly
  for (const args of [['--pr'], ['--write'], ['--write', '--pr']]) {
    const r = cli(root, args)
    assert.equal(r.status, 2)
    assert.match(r.stderr, /^agentlore prune: /)
  }
  const both = cli(root, ['--pr', '--in-place'])
  assert.equal(both.status, 2)
  assert.match(both.stderr, /either --pr or --in-place/)
  assert.ok(existsSync(join(root, '.agentlore', 'rules', 'old-flag.md')))
}) // the full --pr flow (branch, PR, untouched checkout) is in promote.test.js

/** Fake gh, first on PATH: logs its arguments and stdin, answers `issue list` from FAKE_GH_LIST. */
function fakeGh() {
  const dir = realpathSync(mkdtempSync(join(sandbox, 'bin-')))
  const log = join(dir, 'gh.log')
  writeFileSync(join(dir, 'gh'), `#!/bin/sh
printf '%s\\n' "$*" >> "${log}"
if [ "$1" = "issue" ] && [ "$2" = "list" ]; then
  printf '%s' "\${FAKE_GH_LIST:-[]}"
  exit 0
fi
cat >> "${log}.body"
if [ "$2" = "create" ]; then echo "https://github.example/acme/app/issues/12"; fi
exit 0
`)
  chmodSync(join(dir, 'gh'), 0o755)
  const read = (/** @type {string} */ f) => (existsSync(f) ? readFileSync(f, 'utf8') : '')
  return { dir, calls: () => read(log).trim().split('\n').filter(Boolean), body: () => read(`${log}.body`) }
}

test('prune --issue creates the review issue when none is open', { skip: process.platform === 'win32' }, () => {
  const root = repo()
  const gh = fakeGh()
  const r = cli(root, ['--issue'], { PATH: `${gh.dir}:${process.env.PATH}`, GH_TOKEN: 'test-token', FAKE_GH_LIST: '[]' })
  assert.equal(r.status, 0, r.stderr)
  const calls = gh.calls()
  assert.equal(calls[0], `issue list --search ${ISSUE_TITLE} in:title --state open --json number,title,url --limit 20`)
  assert.equal(calls[1], `issue create --title ${ISSUE_TITLE} --body-file -`)
  assert.match(gh.body(), /\*\*Expired rules/)
  assert.match(r.stdout, /agentlore prune: created issue https:\/\/github\.example\/acme\/app\/issues\/12 \(5 items\)/)
})

test('prune --issue updates the open review issue', { skip: process.platform === 'win32' }, () => {
  const root = repo()
  const gh = fakeGh()
  const list = JSON.stringify([{ number: 3, title: 'agentlore: weekly context review (old)' }, { number: 7, title: ISSUE_TITLE }])
  const r = cli(root, ['--issue'], { PATH: `${gh.dir}:${process.env.PATH}`, GH_TOKEN: 'test-token', FAKE_GH_LIST: list })
  assert.equal(r.status, 0, r.stderr)
  assert.equal(gh.calls()[1], 'issue edit 7 --body-file -')
  assert.match(gh.body(), /`old-flag` expired 2026-01-01/)
  assert.match(r.stdout, /agentlore prune: updated issue #7/)
})

test('prune --issue without GH_TOKEN skips quietly and writes the report to stdout', { skip: process.platform === 'win32' }, () => {
  const root = repo()
  const gh = fakeGh()
  const r = cli(root, ['--issue'], { PATH: `${gh.dir}:${process.env.PATH}`, GH_TOKEN: undefined, GITHUB_TOKEN: undefined })
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.stderr, '')
  assert.deepEqual(gh.calls(), [])
  assert.match(r.stdout, /^Weekly review of the team context/)
  assert.match(r.stdout, /\*\*Duplicates/)
})

test('prune --issue without gh skips quietly and writes the report to stdout', { skip: process.platform === 'win32' }, () => {
  const root = repo()
  const empty = realpathSync(mkdtempSync(join(sandbox, 'nobin-')))
  const r = cli(root, ['--issue', '--json'], { PATH: empty, GH_TOKEN: 'test-token' })
  assert.equal(r.status, 0, r.stderr)
  const out = JSON.parse(r.stdout)
  assert.deepEqual(out.issue, { status: 'skipped', reason: 'gh is not installed' })
  assert.equal(out.total, 5)
})
