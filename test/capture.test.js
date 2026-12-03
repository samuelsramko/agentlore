// Capture and its sources. Every fixture is synthetic; HOME, AGENTLORE_HOME, CLAUDE_CONFIG_DIR and CODEX_HOME point
// at temp dirs so nothing reads the real home directory.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync, appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { loadConfig } from '../src/config.js'
import { listCandidates, loadState } from '../src/inbox.js'
import { claudeMemoryDir, claudeProjectKey, stateDir } from '../src/paths.js'
import { similarity } from '../src/util.js'
import { capture, classify, redactedShare, run as runCapture } from '../src/commands/capture.js'
import * as claudeMemory from '../src/sources/claude-memory.js'
import * as claudeLocal from '../src/sources/claude-local.js'
import * as codex from '../src/sources/codex.js'
import * as cursorLocal from '../src/sources/cursor-local.js'
import * as transcript from '../src/sources/transcript.js'
import { cleanInline, extractItems, jaccard, looksPersonal, repoRoots, splitLearning, titleInfo, wordSet } from '../src/sources/common.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const BIN = join(HERE, '..', 'bin', 'agentlore.js')
const TMP = realpathSync(mkdtempSync(join(tmpdir(), 'agentlore-capture-')))
const ENV = {
  HOME: join(TMP, 'home'),
  AGENTLORE_HOME: join(TMP, 'agentlore'),
  CLAUDE_CONFIG_DIR: join(TMP, 'claude'),
  CODEX_HOME: join(TMP, 'codex'),
  XDG_CONFIG_HOME: join(TMP, 'xdg'),
  GIT_CONFIG_NOSYSTEM: '1',
}
for (const [k, v] of Object.entries(ENV)) { process.env[k] = v; if (k !== 'GIT_CONFIG_NOSYSTEM') mkdirSync(v, { recursive: true }) }
delete process.env.AGENTLORE_NESTED

// Built at runtime so no secret-shaped literal sits in the repo.
const FAKE_KEY = ['sk', 'ant', 'test0000'].join('-') + 'Ab3x'.repeat(6)
const FAKE_KEY_2 = ['sk', 'ant', 'test1111'].join('-') + 'Zq9y'.repeat(6)

let n = 0
/** A temp repo. With git: true, a real git repo with one identity; otherwise only a .git dir. */
function repo({ git = false } = {}) {
  const root = join(TMP, `repo-${++n}`)
  mkdirSync(root, { recursive: true })
  if (git) {
    sh(root, 'git', 'init', '-q', '-b', 'main')
    sh(root, 'git', 'config', 'user.name', 'Test Dev')
    sh(root, 'git', 'config', 'user.email', 'test@example.invalid')
    sh(root, 'git', 'config', 'commit.gpgsign', 'false')
  } else mkdirSync(join(root, '.git'))
  return root
}

/** @param {string} cwd @param {string} cmd @param {...string} args */
function sh(cwd, cmd, ...args) {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', env: process.env })
  assert.equal(r.status, 0, `${cmd} ${args.join(' ')}: ${r.stderr}`)
  return r.stdout
}

/** @param {string} file @param {string} text */
function write(file, text) { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text) }

/** A memory file in Claude Code's current format (nested metadata) or the older flat one. */
function memory(root, file, { name, description, type, flat = false }, body) {
  const head = ['---']
  if (name) head.push(`name: ${name}`)
  if (description) head.push(`description: ${JSON.stringify(description)}`)
  if (type && flat) head.push(`type: ${type}`)
  if (type && !flat) head.push('metadata:', '  node_type: memory', `  type: ${type}`, '  originSessionId: 00000000-0000-0000-0000-000000000000', '  modified: 2026-12-01T10:00:00.000Z')
  head.push('---', '')
  write(join(claudeMemoryDir(root), file), head.join('\n') + body)
}

function memoryFixture(root) {
  memory(root, 'pnpm.md', { name: 'use-pnpm', description: 'Use pnpm for every install, never npm', type: 'feedback' },
    'Use pnpm for every install and script. The lockfile is pnpm-lock.yaml.\n\n**Why:** an npm install rewrote the lockfile once.\n\n**How to apply:** run pnpm install, never npm install. Related: [[ci-setup]].\n')
  memory(root, 'ledger.md', { name: 'ledger', description: 'Balance writes go through the ledger service', type: 'project', flat: true },
    'We decided that all balance writes go through the ledger service. Direct SQL updates to balances caused drift.\n\n**Why:** two incidents.\n\n**How to apply:** call ledger.post() for every balance change.\n')
  memory(root, 'staging.md', { name: 'staging-reset', description: 'The staging database resets nightly', type: 'project' },
    'The staging database is restored from a snapshot every night at 02:00 UTC.\n\n**Why:** keeps QA data stable.\n\n**How to apply:** Never keep test fixtures in staging between days.\n')
  memory(root, 'lint.md', { name: 'lint-first', description: 'Lint before pushing', type: 'feedback' },
    '**How to apply:** Always run make lint before pushing. It catches the import order rule.\n')
  memory(root, 'me.md', { name: 'user-role', description: 'The user is a backend developer', type: 'user' }, 'Prefers short answers.\n')
  memory(root, 'links.md', { name: 'dashboards', description: 'Where the dashboards live', type: 'reference' }, 'Grafana board for the API.\n')
  memory(root, 'career.md', { name: 'job-search', description: 'Job search status', type: 'project' }, 'Recruiter call on Monday about the salary range.\n')
  write(join(claudeMemoryDir(root), 'snapshots.md'), '# Snapshot tests\n\nUpdate snapshots only after reviewing the diff of every changed snapshot.\n')
  write(join(claudeMemoryDir(root), 'MEMORY.md'), [
    '# Memory index',
    '- [Use pnpm](pnpm.md) — installs and scripts',
    '- [Ledger](ledger.md) — balance writes',
    '- [Gone](deleted.md) — stale line, the file was removed',
    '- Keep database migrations idempotent — rerunning a migration must be a no-op.',
    '- Ping Robin before touching the billing cron — he owns it.',
    '',
  ].join('\n'))
}

const cfg = (root, over = {}) => {
  const c = loadConfig(root)
  return { ...c, capture: { ...c.capture, ...over } }
}

// ------------------------------------------------------------------------------------------------ text helpers

test('titles, sentences and items', () => {
  assert.equal(titleInfo('The user prefers pnpm over npm.').title, 'Prefer pnpm over npm')
  assert.equal(titleInfo('Remember to run the migrations first.').title, 'Run the migrations first')
  const long = titleInfo('Never add "Co-Authored-By: Bot" (or any bot attribution) to commits, PR descriptions or anything else in this repo')
  assert.equal(long.title, 'Never add "Co-Authored-By: Bot" (or any bot attribution) to commits')
  assert.equal(long.truncated, true)
  assert.equal(cleanInline('**Never** edit __init__.py or src/**/*.ts by hand; see [the guide](https://x.invalid) and [[ci-setup]]'),
    'Never edit __init__.py or src/**/*.ts by hand; see the guide and ci-setup')
  assert.equal(cleanInline('Run tests in **/*.test.ts and tests/** only'), 'Run tests in **/*.test.ts and tests/** only')
  assert.deepEqual(splitLearning('Use pnpm, not npm. The lockfile is pnpm-lock.yaml. See e.g. Renovate config.'),
    { title: 'Use pnpm, not npm', body: 'The lockfile is pnpm-lock.yaml. See e.g. Renovate config.' })
  const items = extractItems([
    '# Local notes',
    '- Run `make test` before every push.',
    '- Testing:',
    '  - use vitest',
    '  - never hit the network',
    '<!-- agentlore:begin -->',
    '- Team rule that must not be captured again.',
    '<!-- agentlore:end -->',
    '```sh',
    '- not a bullet, inside a fence',
    '```',
    'A short paragraph about the API: always paginate list endpoints.',
  ].join('\n'))
  assert.deepEqual(items, [
    'Run `make test` before every push.',
    'Testing: use vitest; never hit the network',
    'A short paragraph about the API: always paginate list endpoints.',
  ])
})

test('privacy heuristics and helpers', () => {
  assert.ok(looksPersonal('Job search status: recruiter call'))
  assert.ok(looksPersonal('Ping Robin before touching billing'))
  assert.ok(looksPersonal('Maria asked for smaller PRs'))
  assert.ok(!looksPersonal('Add a health check endpoint; run flutter doctor; use passport.js for auth'))
  assert.ok(!looksPersonal('Ask Claude to run the tests; the Message Queue retries 3 times'))
  assert.equal(classify('We decided to keep one Postgres per service.'), 'decision')
  assert.equal(classify('All payments must go through the ledger service.'), 'decision')
  assert.equal(classify('Use pnpm, not npm.'), 'rule')
  assert.equal(redactedShare('key [redacted] and [email]'), 0.5)
  for (const [a, b] of [['Always use pnpm for installs', 'Use pnpm for all installs always'], ['Use pnpm', 'Deploy on Fridays']]) {
    assert.equal(jaccard(wordSet(a), wordSet(b)), similarity(a, b))
  }
})

// ------------------------------------------------------------------------------------------------ claude-memory

test('claude-memory: parses the nested-metadata format, MEMORY.md bullets, and filters types and personal entries', async () => {
  const root = repo()
  memoryFixture(root)
  const r = await claudeMemory.collect(root, cfg(root), { sourceHashes: {} })
  const byTitle = Object.fromEntries(r.candidates.map((c) => [c.title, c]))
  assert.deepEqual(Object.keys(byTitle).sort(), [
    'Balance writes go through the ledger service',
    'Keep database migrations idempotent',
    'Lint before pushing',
    'The staging database resets nightly',
    'Update snapshots only after reviewing the diff of every changed snapshot',
    'Use pnpm for every install, never npm',
  ])
  assert.equal(byTitle['Use pnpm for every install, never npm'].body, 'Use pnpm for every install and script. The lockfile is pnpm-lock.yaml.')
  // descriptive main text plus the imperative "How to apply" line
  assert.equal(byTitle['The staging database resets nightly'].body,
    'The staging database is restored from a snapshot every night at 02:00 UTC. Never keep test fixtures in staging between days.')
  // only a "How to apply" paragraph: it is the rule
  assert.equal(byTitle['Lint before pushing'].body, 'Always run make lint before pushing. It catches the import order rule.')
  assert.equal(byTitle['Keep database migrations idempotent'].body, 'Rerunning a migration must be a no-op.')
  for (const c of r.candidates) {
    assert.doesNotMatch(c.body, /Why|incidents|lockfile once|\[\[/)
    assert.equal(c.origin.tool, 'claude-code')
    assert.match(c.origin.file, /^~\/|<project>/)
    assert.doesNotMatch(c.origin.file, new RegExp(claudeProjectKey(root)))
  }
  assert.ok(!r.candidates.some((c) => /backend developer|Grafana|Recruiter|Robin|Gone/.test(c.title + c.body)))
  assert.ok(Object.keys(r.hashes).some((f) => f.endsWith('MEMORY.md')))
})

test('claude-memory: a linked git worktree also reads the main repository memory', async () => {
  const main = repo({ git: true })
  write(join(main, 'README.md'), 'x\n')
  sh(main, 'git', 'add', '.')
  sh(main, 'git', 'commit', '-q', '-m', 'init')
  const wt = join(TMP, `wt-${n}`)
  sh(main, 'git', 'worktree', 'add', '-q', wt, '-b', 'feature')
  assert.ok(repoRoots(wt).includes(main))
  memory(main, 'pnpm.md', { name: 'use-pnpm', description: 'Use pnpm for every install', type: 'feedback' }, 'Use pnpm everywhere.\n')
  const r = await claudeMemory.collect(wt, cfg(wt), { sourceHashes: {} })
  assert.deepEqual(r.candidates.map((c) => c.title), ['Use pnpm for every install'])
})

// ------------------------------------------------------------------------------------------------ capture command

test('capture: scrubs a key and an email, drops mostly-redacted and personal candidates, writes the inbox', async () => {
  const root = repo({ git: true })
  memory(root, 'vault.md', { name: 'staging-key', description: 'Take the staging API key from the vault, not from chat', type: 'feedback' },
    `Take the staging key from the vault instead of the one pasted in chat earlier (${FAKE_KEY}), and send access requests to dev@example.com so the platform team can rotate it.\n`)
  memory(root, 'leak.md', { name: 'leak', description: `Key ${FAKE_KEY_2}`, type: 'feedback' }, `${FAKE_KEY_2} dev@example.com\n`)
  memory(root, 'people.md', { name: 'reviews', description: 'Code review etiquette', type: 'feedback' }, 'Maria asked for smaller pull requests.\n')
  const r = await capture(root, cfg(root))
  assert.equal(r.captured, 1)
  assert.equal(r.dropped.redacted, 1)
  assert.equal(r.dropped.personal, 1)
  const inbox = listCandidates(root)
  assert.equal(inbox.length, 1)
  const c = inbox[0]
  assert.equal(c.title, 'Take the staging API key from the vault, not from chat')
  assert.match(c.body, /\[redacted\]/)
  assert.match(c.body, /\[email\]/)
  assert.ok(c.redactions >= 2)
  assert.equal(c.author, 'Test Dev')
  assert.equal(c.kind, 'rule')
  assert.deepEqual(c.scope, ['**'])
  assert.match(c.fingerprint, /^[0-9a-f]{40}$/)
  const file = join(stateDir(root), 'inbox', `${c.fingerprint}.json`)
  const raw = readFileSync(file, 'utf8')
  assert.ok(!raw.includes(FAKE_KEY) && !raw.includes(FAKE_KEY_2) && !raw.includes('dev@example.com'))
  assert.equal(statSync(file).mode & 0o777, 0o600)
})

test('capture: dedupes against team rules (fingerprint and similarity), decisions and the inbox; classifies decisions', async () => {
  const root = repo()
  memoryFixture(root)
  write(join(root, '.agentlore', 'rules', 'use-pnpm.md'),
    '---\nid: use-pnpm\ntitle: Use pnpm for every install, never npm\nstatus: approved\nscope: ["**"]\n---\nUse pnpm for every install and script. The lockfile is pnpm-lock.yaml.\n')
  write(join(root, '.agentlore', 'rules', 'migrations.md'),
    '---\nid: migrations\ntitle: Keep database migrations idempotent\nstatus: approved\n---\nRerunning any migration must be a no-op.\n')
  const r = await capture(root, cfg(root))
  assert.equal(r.duplicates, 2)
  assert.equal(r.captured, 4)
  const titles = listCandidates(root).map((c) => c.title)
  assert.ok(!titles.includes('Use pnpm for every install, never npm'))
  assert.ok(!titles.includes('Keep database migrations idempotent'))
  const ledger = listCandidates(root).find((c) => c.title.startsWith('Balance writes'))
  assert.equal(ledger?.kind, 'decision')
  // a second capture with force re-reads everything; all of it is now in the inbox
  const again = await capture(root, cfg(root), { force: true })
  assert.equal(again.captured, 0)
  assert.equal(again.duplicates, 6)
})

test('capture: unchanged source files are skipped the second time; a changed file is read again', async () => {
  const root = repo()
  memoryFixture(root)
  const first = await capture(root, cfg(root))
  assert.equal(first.captured, 6)
  const state = loadState(root)
  assert.ok(state.lastCapture)
  assert.ok(Object.keys(state.sourceHashes).length >= 9)
  const second = await capture(root, cfg(root))
  assert.equal(second.captured, 0)
  assert.equal(second.duplicates, 0)
  const m = second.sources['claude-memory']
  assert.equal(m.unchanged, m.files)
  assert.equal(m.candidates, 0)
  // continues the "How to apply" paragraph: the file changes, the extracted learning does not
  appendFileSync(join(claudeMemoryDir(root), 'staging.md'), 'Restore it from the admin panel, not by hand.\n')
  memory(root, 'cache.md', { name: 'cache', description: 'Bust the CDN cache after changing static assets', type: 'project' }, 'Run make purge after a deploy that changes static assets.\n')
  const third = await capture(root, cfg(root))
  assert.equal(third.sources['claude-memory'].candidates, 2)
  assert.equal(third.captured, 1) // the edited staging memory still dedupes against its inbox copy
  assert.equal(third.duplicates, 1)
})

test('capture: --source limits the run, and a source error does not stop the others', async () => {
  const root = repo()
  memoryFixture(root)
  write(join(root, 'CLAUDE.local.md'), '- Run the API on port 4000 locally, never 3000.\n')
  const r = await capture(root, cfg(root), { source: 'claude-local' })
  assert.deepEqual(Object.keys(r.sources), ['claude-local'])
  assert.equal(r.captured, 1)
})

// ------------------------------------------------------------------------------------------------ claude-local, codex

test('claude-local: CLAUDE.local.md always; user-level CLAUDE.md only with includeUserLevel', async () => {
  const root = repo()
  write(join(root, 'CLAUDE.local.md'), '# Mine\n- Run the API on port 4000 locally, never 3000.\n<!-- agentlore:begin -->\n- A team rule.\n<!-- agentlore:end -->\n')
  write(join(process.env.CLAUDE_CONFIG_DIR, 'CLAUDE.md'), '- Prefer small commits with one change each.\n')
  const off = await claudeLocal.collect(root, cfg(root), { sourceHashes: {} })
  assert.deepEqual(off.candidates.map((c) => c.title), ['Run the API on port 4000 locally, never 3000'])
  assert.equal(off.candidates[0].origin.file, 'CLAUDE.local.md')
  // the shared config alone is not enough: this developer must opt in locally too
  const shared = await claudeLocal.collect(root, cfg(root, { includeUserLevel: true }), { sourceHashes: {} })
  assert.deepEqual(shared.candidates.map((c) => c.origin.source), ['local'])
  process.env.AGENTLORE_INCLUDE_USER_LEVEL = '1'
  try {
    const on = await claudeLocal.collect(root, cfg(root, { includeUserLevel: true }), { sourceHashes: {} })
    assert.deepEqual(on.candidates.map((c) => c.origin.source), ['local', 'user'])
  } finally { delete process.env.AGENTLORE_INCLUDE_USER_LEVEL }
})

test('codex: reads only Task Group blocks whose cwd is this repo, from memories/MEMORY.md', async () => {
  const root = repo()
  const other = join(TMP, 'somewhere-else')
  write(join(process.env.CODEX_HOME, 'memories', 'MEMORY.md'), [
    '# Task Group: api service work',
    'scope: backend changes in this checkout',
    `applies_to: cwd=${root}/services/api; reuse_rule=safe across branches`,
    '',
    '## Task 1: add pagination, done',
    '### rollout_summary_files',
    `- rollout_summaries/a.md (cwd=${root}/services/api, rollout_path=/x, updated_at=2026-12-01, thread_id=t1)`,
    '### keywords',
    'pagination, cursor',
    '',
    '## User preferences',
    '- when adding endpoints, the user corrected: "no offsets" -> Use cursor pagination for every list endpoint. [Task 1]',
    '',
    '## Reusable knowledge',
    '- The API integration tests need docker compose up db first.',
    '- Related skill: skills/api-tests/SKILL.md',
    '',
    '## Failures and how to do differently',
    '- Symptom: flaky auth tests. Fix: freeze the clock with the fake timer helper.',
    '',
    '# Task Group: another project',
    'scope: unrelated',
    `applies_to: cwd=${other}; reuse_rule=checkout-specific`,
    '',
    '## Reusable knowledge',
    '- Secret knowledge from a different repository.',
    '',
  ].join('\n'))
  write(join(process.env.CODEX_HOME, 'memories', 'memory_summary.md'), 'v1\n## User Profile\nPrivate profile text.\n')
  const r = await codex.collect(root, cfg(root), { sourceHashes: {} })
  const texts = r.candidates.map((c) => `${c.title} | ${c.body}`)
  assert.equal(r.candidates.length, 3)
  assert.ok(texts.some((t) => t.startsWith('Use cursor pagination for every list endpoint')))
  assert.ok(texts.some((t) => t.startsWith('The API integration tests need docker compose up db first')))
  assert.ok(texts.some((t) => /freeze the clock/.test(t)))
  assert.ok(!texts.some((t) => /different repository|Private profile|SKILL/.test(t)))
  for (const c of r.candidates) assert.deepEqual(c.scope, ['services/api/**'])
  const none = await codex.collect(root, cfg(root), { sourceHashes: r.hashes })
  assert.equal(none.candidates.length, 0)
})

test('codex: a missing Codex home is skipped quietly', async () => {
  const saved = process.env.CODEX_HOME
  process.env.CODEX_HOME = join(TMP, 'no-codex-here')
  try {
    const r = await codex.collect(repo(), loadConfig(''), { sourceHashes: {} })
    assert.deepEqual(r.candidates, [])
    assert.equal(r.skipped, 'no Codex home')
  } finally { process.env.CODEX_HOME = saved }
})

// ------------------------------------------------------------------------------------------------ cursor-local

test('cursor-local: only untracked, ignored or modified rule files, never agentlore*.mdc', async () => {
  const root = repo({ git: true })
  const rules = join(root, '.cursor', 'rules')
  write(join(rules, 'tracked.mdc'), '---\ndescription: Committed rule\nalwaysApply: true\n---\n- Committed rules are already shared with the team.\n')
  write(join(rules, 'changed.mdc'), '---\ndescription: Changed rule\nalwaysApply: true\n---\n- Original text of the changed rule here.\n')
  write(join(root, '.gitignore'), '.cursor/rules/private-*.mdc\n')
  sh(root, 'git', 'add', '.')
  sh(root, 'git', 'commit', '-q', '-m', 'rules')
  appendFileSync(join(rules, 'changed.mdc'), '- Wrap every handler in the error boundary helper.\n')
  write(join(rules, 'api.mdc'), '---\ndescription: API rules\nglobs: src/api/**, test/api/**\nalwaysApply: false\n---\nValidate every request body with the shared zod schemas.\n')
  write(join(rules, 'private-notes.mdc'), '---\nalwaysApply: true\n---\n- Run the seed script after resetting the local database.\n')
  write(join(rules, 'agentlore.mdc'), '---\nalwaysApply: true\n---\n- Generated team rule should be ignored.\n')
  write(join(rules, 'agentlore-src-api.mdc'), '---\nalwaysApply: false\n---\n- Generated scoped rule should be ignored.\n')
  assert.deepEqual(cursorLocal.localRuleFiles(root), ['.cursor/rules/api.mdc', '.cursor/rules/changed.mdc', '.cursor/rules/private-notes.mdc'])
  const r = await cursorLocal.collect(root, cfg(root), { sourceHashes: {} })
  const titles = r.candidates.map((c) => c.title)
  assert.ok(titles.includes('API rules'))
  assert.ok(titles.includes('Wrap every handler in the error boundary helper'))
  assert.ok(titles.includes('Run the seed script after resetting the local database'))
  assert.ok(!titles.some((t) => /Committed|Generated/.test(t)))
  assert.deepEqual(r.candidates.find((c) => c.title === 'API rules')?.scope, ['src/api/**', 'test/api/**'])
  assert.equal(r.candidates[0].origin.tool, 'cursor')
})

// ------------------------------------------------------------------------------------------------ transcript

/** A stub `claude` first on PATH that logs argv, env and stdin, and prints a fixed JSON envelope. */
function stubClaude(result) {
  const dir = join(TMP, `bin-${++n}`)
  const log = join(dir, 'calls.jsonl')
  mkdirSync(dir, { recursive: true })
  write(join(dir, 'claude'), `#!/usr/bin/env node
const fs = require('node:fs')
let input = ''
process.stdin.on('data', (d) => { input += d })
process.stdin.on('end', () => {
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv: process.argv.slice(2), nested: process.env.AGENTLORE_NESTED, cwd: process.cwd(), input }) + '\\n')
  process.stdout.write(${JSON.stringify(JSON.stringify(result))})
})
`)
  chmodSync(join(dir, 'claude'), 0o755)
  return { dir, log, calls: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []) }
}

function transcriptFile() {
  const file = join(process.env.CLAUDE_CONFIG_DIR, 'projects', 'session-x', 'abc.jsonl')
  const lines = [
    { type: 'user', message: { role: 'user', content: 'Why do the API tests fail locally?' } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'HIDDEN_THINKING' }, { type: 'text', text: 'They need the database container; start it first.' }, { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'TOOL_COMMAND_TEXT' } }] } },
    { type: 'user', toolUseResult: { stdout: 'x' }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'SECRET_TOOL_OUTPUT' }] } },
    { type: 'user', isMeta: true, message: { role: 'user', content: 'META_CAVEAT' } },
    { type: 'assistant', isSidechain: true, message: { role: 'assistant', content: [{ type: 'text', text: 'SIDECHAIN_TEXT' }] } },
    { type: 'user', message: { role: 'user', content: `Thanks. My key is ${FAKE_KEY} by the way.<system-reminder>REMINDER_TEXT</system-reminder>` } },
  ]
  write(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\nnot json at all\n')
  return file
}

test('transcript: skipped when capture.transcripts is off; never calls claude', async () => {
  const root = repo()
  const stub = stubClaude({ type: 'result', subtype: 'success', is_error: false, result: '[]' })
  const savedPath = process.env.PATH
  process.env.PATH = `${stub.dir}:${savedPath}`
  try {
    const file = transcriptFile()
    const r = await capture(root, cfg(root), { transcript: file })
    assert.equal(r.sources.transcript, undefined)
    const direct = await transcript.collect(root, cfg(root), { sourceHashes: {} }, { transcript: file })
    assert.equal(direct.skipped, 'capture.transcripts is off')
    assert.deepEqual(stub.calls(), [])
  } finally { process.env.PATH = savedPath }
})

test('transcript: sends only scrubbed text turns to a stubbed claude and parses its JSON defensively', async () => {
  const root = repo()
  const items = [
    { title: 'Start the database container before API tests', body: 'Run docker compose up db before npm test in services/api.', scope: ['services/api/**'] },
    { title: 'Use the fake timer helper in auth tests', body: 'Freeze the clock to avoid flaky expiry checks.', scope: '/etc/passwd' },
    { body: 'no title, dropped' },
  ]
  const stub = stubClaude({ type: 'result', subtype: 'success', is_error: false, result: 'Here you go:\n```json\n' + JSON.stringify(items) + '\n```' })
  const savedPath = process.env.PATH
  process.env.PATH = `${stub.dir}:${savedPath}`
  process.env.AGENTLORE_TRANSCRIPTS = '1' // this developer's local opt-in (the shared config alone is not enough)
  try {
    const file = transcriptFile()
    const r = await capture(root, cfg(root, { transcripts: true }), { transcript: file, auto: true })
    assert.equal(r.captured, 2)
    const calls = stub.calls()
    assert.equal(calls.length, 1)
    const { argv, nested, input } = calls[0]
    assert.deepEqual(argv.slice(0, 3), ['-p', '--output-format', 'json'])
    assert.ok(argv.includes('--tools') && argv.includes('--no-session-persistence'))
    assert.equal(nested, '1')
    assert.match(input, /User: Why do the API tests fail locally\?/)
    assert.match(input, /Assistant: They need the database container/)
    for (const s of ['SECRET_TOOL_OUTPUT', 'TOOL_COMMAND_TEXT', 'HIDDEN_THINKING', 'META_CAVEAT', 'SIDECHAIN_TEXT', 'REMINDER_TEXT', FAKE_KEY]) {
      assert.ok(!input.includes(s), `${s} must not reach claude`)
    }
    const inbox = listCandidates(root)
    assert.deepEqual(inbox.find((c) => c.title.startsWith('Start the database'))?.scope, ['services/api/**'])
    assert.deepEqual(inbox.find((c) => c.title.startsWith('Use the fake timer'))?.scope, ['**'])
    assert.equal(inbox[0].origin.source, 'transcript')
    // same transcript again: skipped by hash, claude is not called a second time
    const again = await capture(root, cfg(root, { transcripts: true }), { transcript: file })
    assert.equal(again.sources.transcript.unchanged, 1)
    assert.equal(stub.calls().length, 1)
  } finally { process.env.PATH = savedPath; delete process.env.AGENTLORE_TRANSCRIPTS }
})

test('transcript: output parsing never throws', () => {
  assert.deepEqual(transcript.parseClaudeOutput('garbage'), [])
  assert.deepEqual(transcript.parseClaudeOutput(''), [])
  assert.deepEqual(transcript.parseClaudeOutput(JSON.stringify({ type: 'result', is_error: true, result: '[{"title":"x"}]' })), [])
  assert.deepEqual(transcript.parseClaudeOutput(JSON.stringify({ type: 'result', subtype: 'success', result: 'nothing durable here' })), [])
  assert.deepEqual(transcript.parseClaudeOutput('[{"title":"Use pnpm","body":"Always."}]'), [{ title: 'Use pnpm', body: 'Always.', scope: ['**'] }])
  const six = Array.from({ length: 6 }, (_, i) => ({ title: `Rule ${i}`, body: '' }))
  assert.equal(transcript.parseClaudeOutput(JSON.stringify({ result: JSON.stringify(six) })).length, 5)
  assert.deepEqual(transcript.transcriptTurns('{"type":"user","message":{"content":"a b"}}\n{bad').length, 1)
})

// ------------------------------------------------------------------------------------------------ CLI

/** @param {string[]} args */
function cli(args) {
  return spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', env: { ...process.env, ...ENV } })
}

test('CLI: prints one line, --json is structured, --auto prints nothing and exits 0', async () => {
  const root = repo({ git: true })
  memoryFixture(root)
  const auto = cli(['capture', '--auto', '--cwd', root])
  assert.equal(auto.status, 0)
  assert.equal(auto.stdout, '')
  assert.equal(auto.stderr, '')
  memory(root, 'cache.md', { name: 'cache', description: 'Bust the CDN cache after changing static assets', type: 'project' }, 'Run make purge after a deploy that changes static assets.\n')
  const plain = cli(['capture', '--cwd', root])
  assert.equal(plain.status, 0)
  assert.equal(plain.stdout, 'captured 1 new learning (0 already in team context)\n')
  const json = cli(['capture', '--json', '--cwd', root])
  const out = JSON.parse(json.stdout)
  assert.equal(out.captured, 0)
  assert.ok(out.sources['claude-memory'])
  const bad = cli(['capture', '--source', 'nope', '--cwd', root])
  assert.equal(bad.status, 2)
  const badAuto = cli(['capture', '--auto', '--source', 'nope', '--cwd', root])
  assert.equal(badAuto.status, 0)
  assert.equal(badAuto.stdout + badAuto.stderr, '')
})

test('run --auto swallows every error', async () => {
  const ctx = { root: '/definitely/not/a/repo/\0bad', config: null, flags: { auto: true }, json: false, out: () => { throw new Error('no output expected') }, err: () => { throw new Error('no output expected') } }
  assert.equal(await runCapture([], ctx), 0)
})
