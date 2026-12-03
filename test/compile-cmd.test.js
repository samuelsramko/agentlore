import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { BEGIN } from '../src/compile.js'
import { cleanup, cli, read, repo, writeFiles } from './helpers.js'

after(cleanup)

const RULE = '---\nid: use-pnpm\ntitle: Use pnpm, not npm\nstatus: approved\nscope: ["**"]\n---\nThe lockfile is pnpm-lock.yaml.\n'

/** A repo with .agentlore/ set up (no init run). @param {Record<string, any>} [config] */
function setUp(config = { version: 1, targets: ['claude', 'agents'] }) {
  return repo({
    '.agentlore/config.json': JSON.stringify(config, null, 2) + '\n',
    '.agentlore/rules/use-pnpm.md': RULE,
    'CLAUDE.md': '# Project\n\nHand-written notes stay.\n',
  })
}

test('compile without .agentlore/ exits 2 with a hint to run init', () => {
  const root = repo()
  const r = cli(root, 'compile')
  assert.equal(r.code, 2)
  assert.equal(r.stdout, '')
  assert.match(r.stderr, /agentlore init/)
  assert.equal(r.stderr.trim().split('\n').length, 1)
})

test('compile writes changed files, then reports up to date', () => {
  const root = setUp()
  const r = cli(root, 'compile')
  assert.equal(r.code, 0, r.stderr)
  assert.deepEqual(r.lines, ['updated CLAUDE.md', 'updated AGENTS.md'])
  assert.ok(read(root, 'CLAUDE.md').startsWith('# Project\n\nHand-written notes stay.\n'))
  assert.match(read(root, 'CLAUDE.md'), /- Use pnpm, not npm\. The lockfile is pnpm-lock\.yaml\./)
  assert.ok(read(root, 'AGENTS.md').includes(BEGIN))
  const again = cli(root, 'compile')
  assert.equal(again.code, 0)
  assert.deepEqual(again.lines, ['up to date'])
})

test('compile --check exits 0 when up to date and 1 when not, writing nothing', () => {
  const root = setUp()
  const first = cli(root, 'compile', '--check')
  assert.equal(first.code, 1)
  assert.deepEqual(first.lines.slice(0, 2), ['out of date: CLAUDE.md', 'out of date: AGENTS.md'])
  assert.match(first.lines[2], /run agentlore compile/)
  assert.equal(read(root, 'CLAUDE.md'), '# Project\n\nHand-written notes stay.\n')
  assert.equal(existsSync(join(root, 'AGENTS.md')), false)

  assert.equal(cli(root, 'compile').code, 0)
  const ok = cli(root, 'compile', '--check')
  assert.equal(ok.code, 0)
  assert.deepEqual(ok.lines, ['up to date'])

  writeFiles(root, { '.agentlore/rules/tests.md': '---\nid: tests\ntitle: Run tests before pushing\n---\n' })
  const stale = cli(root, 'compile', '--check')
  assert.equal(stale.code, 1)
  assert.ok(stale.lines.includes('out of date: CLAUDE.md'))
  assert.doesNotMatch(read(root, 'CLAUDE.md'), /Run tests before pushing/)

  // hand edits outside the markers do not make the block stale
  cli(root, 'compile')
  writeFiles(root, { 'CLAUDE.md': read(root, 'CLAUDE.md') + '\nMore notes.\n' })
  assert.equal(cli(root, 'compile', '--check').code, 0)
})

test('compile --json emits the result object', () => {
  const root = setUp()
  const check = cli(root, 'compile', '--check', '--json')
  assert.equal(check.code, 1)
  const res = JSON.parse(check.stdout)
  assert.equal(res.check, true)
  assert.equal(res.upToDate, false)
  assert.deepEqual(res.outOfDate, ['CLAUDE.md', 'AGENTS.md'])
  assert.deepEqual(res.written, [])
  assert.deepEqual(res.targets.map((/** @type {any} */ t) => t.target), ['claude', 'agents'])
  assert.equal(typeof res.lines, 'number')
  assert.deepEqual(res.warnings, [])

  const write = JSON.parse(cli(root, 'compile', '--json').stdout)
  assert.equal(write.check, false)
  assert.deepEqual(write.written, ['CLAUDE.md', 'AGENTS.md'])
  const done = JSON.parse(cli(root, 'compile', '--json').stdout)
  assert.equal(done.upToDate, true)
  assert.deepEqual(done.written, [])
})

test('compile says how many proposed decisions are not active', () => {
  const root = setUp()
  const decision = (/** @type {string} */ id, /** @type {string} */ status) =>
    `---\nid: "${id}"\ntitle: Decision ${id}\nstatus: ${status}\n---\n## Decision\nDo ${id}.\n`
  writeFiles(root, { '.agentlore/decisions/0001-decision-0001.md': decision('0001', 'proposed') })
  let r = cli(root, 'compile')
  assert.equal(r.code, 0, r.stderr)
  assert.deepEqual(r.lines, ['updated CLAUDE.md', 'updated AGENTS.md', '1 proposed decision is not active; set status: accepted to compile it'])
  writeFiles(root, { '.agentlore/decisions/0002-decision-0002.md': decision('0002', 'proposed') })
  r = cli(root, 'compile', '--check')
  assert.equal(r.code, 0)
  assert.deepEqual(r.lines, ['up to date', '2 proposed decisions are not active; set status: accepted to compile them'])
  writeFiles(root, { '.agentlore/decisions/0002-decision-0002.md': decision('0002', 'accepted') })
  r = cli(root, 'compile', '--check')
  assert.equal(r.code, 1)
  assert.deepEqual(r.lines.slice(-2), ['run agentlore compile (or npx @samthebuilder/agentlore compile) and commit the result', '1 proposed decision is not active; set status: accepted to compile it'])
  assert.equal(JSON.parse(cli(root, 'compile', '--json').stdout).proposed, 1)
})

test('budget warnings go to stderr', () => {
  const root = setUp({ version: 1, targets: ['claude'], budget: { maxLines: 3 } })
  const r = cli(root, 'compile')
  assert.equal(r.code, 0)
  assert.deepEqual(r.lines, ['updated CLAUDE.md'])
  assert.match(r.stderr, /over the budget of 3/)
  const json = cli(root, 'compile', '--check', '--json')
  assert.equal(json.code, 0)
  assert.equal(JSON.parse(json.stdout).warnings.length, 1)
  assert.match(json.stderr, /over the budget/)
})

test('compile reports removed files, honours --quiet and rejects bad input', () => {
  const root = setUp({ version: 1, targets: ['cursor'] })
  writeFiles(root, { '.agentlore/rules/money.md': '---\nid: money\ntitle: Amounts are integers\nscope: ["src/payments/**"]\n---\n' })
  assert.equal(cli(root, 'compile').code, 0)
  assert.ok(existsSync(join(root, '.cursor', 'rules', 'agentlore-src-payments.mdc')))
  writeFiles(root, { '.agentlore/rules/money.md': '---\nid: money\ntitle: Amounts are integers\nstatus: proposed\n---\n' })
  assert.deepEqual(cli(root, 'compile').lines, ['removed .cursor/rules/agentlore-src-payments.mdc'])

  writeFiles(root, { '.agentlore/rules/x.md': '---\nid: x\ntitle: Something new\n---\n' })
  const quiet = cli(root, 'compile', '--quiet')
  assert.equal(quiet.code, 0)
  assert.equal(quiet.stdout + quiet.stderr, '')

  assert.equal(cli(root, 'compile', '--chek').code, 2)
  writeFiles(root, { '.agentlore/config.json': '{ nope' })
  const bad = cli(root, 'compile')
  assert.equal(bad.code, 2)
  assert.match(bad.stderr, /config\.json is not valid JSON/)
})
