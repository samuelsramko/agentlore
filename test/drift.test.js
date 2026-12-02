import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const BIN = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'agentlore.js')
const sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'agentlore-drift-')))
const ENV = { HOME: join(sandbox, 'home'), AGENTLORE_HOME: join(sandbox, 'agentlore-home'), CLAUDE_CONFIG_DIR: join(sandbox, 'claude') }
Object.assign(process.env, ENV)

const { conflictsForSession, drift, excerpt, proseOnly } = await import('../src/commands/drift.js')
const { compile } = await import('../src/compile.js')
const { loadConfig } = await import('../src/config.js')
const { addCandidate } = await import('../src/inbox.js')
const { claudeMemoryDir } = await import('../src/paths.js')

/** @param {string} file @param {string} text */
function put(file, text) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
}

const LONG_USER_LINE = 'Always use npm when installing packages, because the corporate registry mirror only proxies the npm client.'

/** A repo with one team rule (use pnpm) and local files that contradict it. */
function repo({ local = true } = {}) {
  const root = realpathSync(mkdtempSync(join(sandbox, 'repo-')))
  mkdirSync(join(root, '.git'))
  put(join(root, '.agentlore', 'config.json'), JSON.stringify({ version: 1, targets: ['claude'] }))
  put(join(root, '.agentlore', 'rules', 'use-pnpm.md'), '---\nid: use-pnpm\ntitle: Use pnpm, not npm\nstatus: approved\n---\nUse pnpm for every install and script.\n')
  put(join(root, '.agentlore', 'rules', 'run-tests.md'), '---\nid: run-tests\ntitle: Run tests before pushing\n---\n')
  if (local) {
    put(join(root, 'CLAUDE.local.md'), '# My notes\n\n- Use npm for installs.\n- Keep commits small.\n\n```sh\nnpm install\n```\n')
    put(join(root, '.cursor', 'rules', 'mine.mdc'), '---\ndescription: local\nalwaysApply: true\n---\nNever use pnpm in this repo.\n')
    // Owned by agentlore: ignored even if it says the opposite.
    put(join(root, '.cursor', 'rules', 'agentlore.mdc'), '---\nalwaysApply: true\n---\nUse npm.\n')
    put(join(claudeMemoryDir(root), 'npm.md'), '---\nname: npm\ndescription: Prefer npm over pnpm for this project.\ntype: feedback\n---\nThe user said so.\n')
    put(join(claudeMemoryDir(root), 'MEMORY.md'), '- [npm](npm.md) - use npm here\n')
  }
  return root
}

test('drift: local files that contradict a team rule, with 60-char excerpts', () => {
  put(join(ENV.CLAUDE_CONFIG_DIR, 'CLAUDE.md'), `# Global\n${LONG_USER_LINE}\n`)
  try {
    const root = repo()
    const r = drift(root, loadConfig(root))
    const got = r.conflicts.map((c) => `${c.source}:${c.line}:${c.rule}`).sort()
    assert.deepEqual(got, [
      '.cursor/rules/mine.mdc:5:use-pnpm',
      'CLAUDE.local.md:3:use-pnpm',
      'memory/npm.md:3:use-pnpm',
      '$CLAUDE_CONFIG_DIR/CLAUDE.md:2:use-pnpm', // outside HOME, so not shown as ~/.claude
    ].sort())
    for (const c of r.conflicts) assert.ok(c.excerpt.length <= 60, c.excerpt)
    const user = r.conflicts.find((c) => c.kind === 'claude-user')
    assert.ok(user && user.excerpt.endsWith('…') && LONG_USER_LINE.startsWith(user.excerpt.slice(0, -1)))
    assert.equal(r.ok, false)
  } finally {
    put(join(ENV.CLAUDE_CONFIG_DIR, 'CLAUDE.md'), '')
  }
})

test('drift: out-of-date targets, pending inbox, expired and stale team rules', () => {
  const root = repo({ local: false })
  const cfg = loadConfig(root)
  let r = drift(root, cfg)
  assert.deepEqual(r.outOfDate, ['CLAUDE.md'])
  assert.deepEqual(r.conflicts, [])
  assert.equal(r.inbox.pending, 0)

  compile(root, cfg)
  addCandidate(root, {
    fingerprint: 'f'.repeat(40), kind: 'rule', title: 'Use the ledger', body: 'Write balances through the ledger.', scope: ['**'],
    author: 'alice', origin: { tool: 'claude-code', source: 'memory' }, capturedAt: '2026-12-02T10:00:00Z', redactions: 0,
  })
  put(join(root, '.agentlore', 'rules', 'old.md'), '---\nid: old\ntitle: Old\nexpires: 2020-01-01\n---\n')
  put(join(root, '.agentlore', 'rules', 'legacy.md'), '---\nid: legacy\ntitle: Legacy API\nrefs: ["src/legacy.ts"]\n---\n')
  compile(root, cfg)
  r = drift(root, cfg)
  assert.deepEqual(r.outOfDate, [])
  assert.equal(r.inbox.pending, 1)
  assert.deepEqual(r.expired.map((e) => e.rule), ['old'])
  assert.deepEqual(r.stale.map((s) => [s.id, s.ref, s.reason]), [['legacy', 'src/legacy.ts', 'does not exist']])
})

test('conflictsForSession: at most 3 short strings, never throws', () => {
  put(join(ENV.CLAUDE_CONFIG_DIR, 'CLAUDE.md'), `${LONG_USER_LINE}\n`)
  try {
    const root = repo()
    const lines = conflictsForSession(root, loadConfig(root))
    assert.equal(lines.length, 3)
    for (const l of lines) {
      assert.ok(l.length < 220, l)
      assert.match(l, /contradicts team rule "Use pnpm, not npm" \(\.agentlore\/rules\/use-pnpm\.md\)$/)
      assert.ok(!l.includes(LONG_USER_LINE))
    }
  } finally {
    put(join(ENV.CLAUDE_CONFIG_DIR, 'CLAUDE.md'), '')
  }
  assert.deepEqual(conflictsForSession(repo({ local: false })), [])
  assert.deepEqual(conflictsForSession(''), [])
  assert.deepEqual(conflictsForSession(join(sandbox, 'does-not-exist')), [])
})

test('proseOnly blanks front matter, code, headings and the agentlore block but keeps line numbers', () => {
  const text = '---\ndescription: Prefer npm\nname: x\n---\n# Heading\nUse npm.\n```\nnpm i\n```\n<!-- agentlore:begin -->\nUse pnpm.\n<!-- agentlore:end -->\n'
  const out = proseOnly(text, { keepDescription: true }).split('\n')
  assert.equal(out.length, text.split('\n').length)
  assert.equal(out[1], 'Prefer npm')
  assert.equal(out[4], '')
  assert.equal(out[5], 'Use npm.')
  assert.equal(out[7], '')
  assert.equal(out[10], '')
  assert.equal(excerpt('- token=abcd1234efgh5678 in my notes'), 'token=[redacted] in my notes')
})

/** @param {string} root @param {...string} args */
const cli = (root, ...args) => spawnSync(process.execPath, [BIN, 'drift', ...args, '--cwd', root], { env: { ...process.env, ...ENV }, encoding: 'utf8' })

test('drift CLI: short text report and exit 1 on drift; --json; exit 0 when in sync', () => {
  const root = repo()
  const r = cli(root)
  assert.equal(r.status, 1, r.stderr)
  const lines = r.stdout.trim().split('\n')
  assert.match(lines[0], /^agentlore drift: 3 conflicts, 1 file out of date$/)
  assert.ok(lines.some((l) => /^out of date {2}CLAUDE\.md: run agentlore compile$/.test(l)))
  assert.ok(lines.some((l) => /^conflict {5}CLAUDE\.local\.md:3 "Use npm for installs\." vs team rule use-pnpm$/.test(l)))
  assert.ok(lines.length <= 8)

  const j = cli(root, '--json')
  assert.equal(j.status, 1)
  const out = JSON.parse(j.stdout)
  assert.equal(out.ok, false)
  assert.equal(out.conflicts.length, 3)
  assert.deepEqual(out.outOfDate, ['CLAUDE.md'])

  const clean = repo({ local: false })
  compile(clean, loadConfig(clean))
  const ok = cli(clean)
  assert.equal(ok.status, 0, ok.stdout + ok.stderr)
  assert.match(ok.stdout, /^agentlore drift: in sync/)
})
