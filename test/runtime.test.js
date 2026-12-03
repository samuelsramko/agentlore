// Runtime safety: the background lock, SessionStart output size, symlinks, strays after a kill, git hooks in the
// temporary worktree, text-preserving settings.json edits, uninstall, the per-developer privacy opt-in, the hook command.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BIN, candidate, cli, ghCalls, git, isolate, makeRepo, remoteBranches, waitFor } from './loop-helpers.js'
import { compile } from '../src/compile.js'
import { loadConfig, privacyOptIn } from '../src/config.js'
import { addCandidate, acquireLock, listCandidates, lockFile, releaseLock } from '../src/inbox.js'
import { listSkipped, loadRules } from '../src/model.js'
import { stateDir } from '../src/paths.js'
import { hookCommand, installHooks, removeHooks } from '../src/settings.js'
import { newBranchName } from '../src/git.js'
import { MAX_CONTEXT_CHARS } from '../src/commands/hook.js'
import { resolveInside, safeWrite } from '../src/util.js'
import { version } from '../src/cli.js'

const { base } = isolate('runtime')
const SRC = (/** @type {string} */ rel) => fileURLToPath(new URL(`../src/${rel}`, import.meta.url))
const V = version()
/** Symlinks, signals and /bin/sh: POSIX only (CI runs on Linux). */
const posix = { skip: process.platform === 'win32' }

/** @param {string} cmd @param {string[]} args @param {import('node:child_process').SpawnOptions} [opts] @returns {Promise<{ code: number|null, stdout: string }>} */
function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'ignore'], ...opts })
    let stdout = ''
    child.stdout?.on('data', (d) => { stdout += d })
    child.on('close', (code) => resolve({ code, stdout }))
  })
}

// ------------------------------------------------------------------------------------------------ the lock

const LOCKER = join(base, 'locker.mjs')
writeFileSync(LOCKER, [
  "import { mkdirSync, readdirSync, writeFileSync } from 'node:fs'",
  "import { join } from 'node:path'",
  `import { acquireLock, releaseLock } from ${JSON.stringify(SRC('inbox.js'))}`,
  'const [root, startAt, tried, n] = process.argv.slice(2)',
  'while (Date.now() < Number(startAt)) {} // every process tries at the same instant',
  'const got = acquireLock(root)',
  'writeFileSync(join(tried, String(process.pid)), got ? "1" : "0")',
  "process.stdout.write(got ? '1' : '0')",
  '// the holder keeps the lock until every process has tried (also when one started late)',
  'const end = Date.now() + 10_000',
  'const wait = () => (readdirSync(tried).length >= Number(n) || Date.now() > end ? (releaseLock(root), process.exit(0)) : setTimeout(wait, 10))',
  'if (got) wait()',
  '',
].join('\n'))

let rounds = 0
/** Starts `n` processes that try to take the lock at the same moment; resolves to how many got it. @param {string} root @param {number} n */
async function race(root, n) {
  const tried = join(base, `tried-${++rounds}`)
  mkdirSync(tried)
  const at = Date.now() + 600
  const results = await Promise.all(Array.from({ length: n }, () => run(process.execPath, [LOCKER, root, String(at), tried, String(n)])))
  for (const r of results) assert.equal(r.code, 0)
  return results.filter((r) => r.stdout === '1').length
}

test('the lock: 8 processes started at once over 10 rounds, exactly one holder per round', async () => {
  const { root } = makeRepo(base, { remote: false })
  for (let round = 0; round < 10; round++) {
    assert.equal(await race(root, 8), 1, `round ${round}`)
    assert.equal(existsSync(lockFile(root)), false, 'the holder released it')
  }
})

test('the lock: a stale lock (dead pid) is taken over by exactly one of 8 processes', async () => {
  const { root } = makeRepo(base, { remote: false })
  for (let round = 0; round < 5; round++) {
    const dead = spawnSync(process.execPath, ['-e', '']).pid
    writeFileSync(lockFile(root), JSON.stringify({ pid: dead, ts: new Date().toISOString() }))
    assert.equal(await race(root, 8), 1, `round ${round}`)
    assert.equal(existsSync(lockFile(root)), false)
    assert.equal(existsSync(`${lockFile(root)}.takeover`), false)
  }
  // a lock older than 10 minutes is stale even when its pid is alive
  writeFileSync(lockFile(root), JSON.stringify({ pid: process.pid, ts: new Date(Date.now() - 11 * 60_000).toISOString() }))
  assert.equal(await race(root, 4), 1)
})

test('releaseLock removes the lock only while it is still ours', () => {
  const { root } = makeRepo(base, { remote: false })
  assert.equal(acquireLock(root), true)
  assert.equal(acquireLock(root), false) // held, also for this process
  const other = JSON.stringify({ pid: 1, ts: new Date().toISOString(), token: 'someone-else' })
  writeFileSync(lockFile(root), other) // another run took it over (ours had gone stale)
  releaseLock(root)
  assert.equal(readFileSync(lockFile(root), 'utf8'), other)
  rmSync(lockFile(root))
  assert.equal(acquireLock(root), true)
  releaseLock(root)
  assert.equal(existsSync(lockFile(root)), false)
})

// ------------------------------------------------------------------------------------------------ SessionStart output

test('session-start with 150 long rules prints valid JSON, capped at a line boundary', () => {
  const { root } = makeRepo(base, { remote: false })
  const body = 'Keep every handler small and test it with the shared fixtures before you merge it. '.repeat(14).trim()
  for (let i = 0; i < 150; i++) {
    writeFileSync(join(root, '.agentlore', 'rules', `rule-${i}.md`), `---\nid: rule-${i}\ntitle: Rule number ${i}\nstatus: approved\n---\n${body}\n`)
  }
  const r = cli(['hook', 'session-start'], { cwd: root, input: JSON.stringify({ cwd: root }) })
  assert.equal(r.status, 0)
  assert.equal(r.stderr, '')
  assert.ok(r.stdout.endsWith('}\n'))
  const ctx = JSON.parse(r.stdout).hookSpecificOutput.additionalContext
  assert.ok(ctx.length <= MAX_CONTEXT_CHARS, `${ctx.length} characters`)
  assert.match(ctx.split('\n').at(-1), /^\(agentlore: \d+ more lines cut to keep this short; the full team context is in \.agentlore\/\)$/)
  const lines = ctx.split('\n')
  assert.deepEqual(lines.slice(0, 5), ['agentlore: the team context below is newer than your local CLAUDE.md; where they differ, follow this one', '# Team context', lines[2], '', '## Rules'])
  assert.ok(lines.slice(5, -1).every((l) => /^- Rule number \d+\. Keep every handler .*merge it\.$/.test(l)), 'only whole lines are kept')
})

test('writeFully writes everything to a non-blocking pipe whose reader is slow', async () => {
  const script = join(base, 'writer.mjs')
  writeFileSync(script, [
    `import { writeFully } from ${JSON.stringify(SRC('util.js'))}`,
    'void process.stdout // makes fd 1 a non-blocking pipe, as in the hook',
    "const ok = writeFully(1, 'x'.repeat(300_000) + '\\n')",
    'process.exit(ok ? 0 : 3)',
    '',
  ].join('\n'))
  const child = spawn(process.execPath, [script], { stdio: ['ignore', 'pipe', 'ignore'] })
  let n = 0
  child.stdout.pause() // the pipe fills up; the writer must wait instead of dropping the rest
  setTimeout(() => { child.stdout.on('data', (d) => { n += d.length }); child.stdout.resume() }, 300)
  const code = await new Promise((resolve) => child.on('close', resolve))
  assert.equal(code, 0)
  assert.equal(n, 300_001)
})

// ------------------------------------------------------------------------------------------------ symlinks

test('rules: symlinked files and directories are never read; listSkipped reports them', posix, () => {
  const { root, dir } = makeRepo(base, { remote: false })
  const secret = join(dir, 'secret.txt')
  writeFileSync(secret, '---\nid: leak\ntitle: SECRET_KEY_MATERIAL\n---\nSECRET_KEY_MATERIAL\n')
  symlinkSync(secret, join(root, '.agentlore', 'rules', 'leak.md'))
  mkdirSync(join(root, '.agentlore', 'rules', 'dir.md'))
  assert.deepEqual(loadRules(root).map((r) => r.id), ['use-pnpm'])
  assert.deepEqual(listSkipped(root), [
    { rel: '.agentlore/rules/dir.md', reason: 'not a regular file' },
    { rel: '.agentlore/rules/leak.md', reason: 'symlink not allowed' },
  ])
  compile(root, loadConfig(root))
  assert.doesNotMatch(readFileSync(join(root, 'CLAUDE.md'), 'utf8'), /SECRET_KEY_MATERIAL/)

  const outside = join(dir, 'outside-rules')
  mkdirSync(outside)
  writeFileSync(join(outside, 'x.md'), '---\nid: x\ntitle: OUTSIDE_RULE\n---\n')
  rmSync(join(root, '.agentlore', 'decisions'), { recursive: true })
  symlinkSync(outside, join(root, '.agentlore', 'decisions'))
  assert.ok(listSkipped(root).some((s) => s.rel === '.agentlore/decisions' && s.reason === 'symlink not allowed'))
})

test('safeWrite: a symlink inside the repo is written at its target and kept; one leaving the repo is refused', posix, () => {
  const { root, dir } = makeRepo(base, { remote: false })
  writeFileSync(join(root, 'AGENTS.md'), 'old\n')
  rmSync(join(root, 'CLAUDE.md'))
  symlinkSync('AGENTS.md', join(root, 'CLAUDE.md'))
  safeWrite(root, 'CLAUDE.md', 'new\n')
  assert.equal(readlinkSync(join(root, 'CLAUDE.md')), 'AGENTS.md')
  assert.equal(readFileSync(join(root, 'AGENTS.md'), 'utf8'), 'new\n')

  const outside = join(dir, 'outside.md')
  writeFileSync(outside, 'mine\n')
  rmSync(join(root, 'AGENTS.md'))
  symlinkSync(outside, join(root, 'AGENTS.md'))
  assert.throws(() => safeWrite(root, 'AGENTS.md', 'x'), /symlink that leaves the repository/)
  assert.equal(readFileSync(outside, 'utf8'), 'mine\n')
  assert.ok(lstatSync(join(root, 'AGENTS.md')).isSymbolicLink())

  const outDir = join(dir, 'out-dir')
  mkdirSync(outDir)
  symlinkSync(outDir, join(root, '.cursor'))
  assert.throws(() => safeWrite(root, '.cursor/rules/agentlore.mdc', 'x'), /leaves the repository/)
  assert.deepEqual(readdirSync(outDir), [])
  assert.throws(() => resolveInside(root, join(root, '..', 'x')), /outside the repository/)

  symlinkSync('docs/NOTES.md', join(root, 'NOTES.md')) // dangling, inside: created at the target
  safeWrite(root, 'NOTES.md', 'n\n')
  assert.equal(readFileSync(join(root, 'docs', 'NOTES.md'), 'utf8'), 'n\n')
  assert.ok(lstatSync(join(root, 'NOTES.md')).isSymbolicLink())
})

test('promote refuses a committed symlink under .agentlore/: nothing pushed, nothing written outside', posix, () => {
  const { root, dir, bare, env } = makeRepo(base)
  const secret = join(dir, 'id_key')
  writeFileSync(secret, 'PRIVATE_KEY_BYTES\n')
  symlinkSync(secret, join(root, '.agentlore', 'rules', 'key.md'))
  const outside = join(dir, 'elsewhere')
  mkdirSync(outside)
  symlinkSync(outside, join(root, '.agentlore', 'decisions', 'more'))
  git(['add', '-A'], root)
  git(['commit', '-q', '-m', 'links'], root)
  git(['push', '-q', 'origin', 'main'], root)
  addCandidate(root, candidate('Run the linter before committing', 'Run pnpm lint before every commit.'))
  const r = cli(['promote'], { cwd: root, env })
  assert.equal(r.status, 2)
  assert.match(r.stderr, /refusing to commit: \.agentlore\/(rules\/key\.md|decisions\/more) is a symlink/)
  assert.deepEqual(remoteBranches(bare), ['main'])
  assert.deepEqual(readdirSync(outside), [])
  assert.equal(readFileSync(secret, 'utf8'), 'PRIVATE_KEY_BYTES\n')
  assert.deepEqual(readdirSync(stateDir(root)).filter((f) => f.startsWith('wt-')), [])
})

test('init writes a symlinked settings.json at its in-repo target and refuses one that leaves the repo', posix, () => {
  const { root, dir } = makeRepo(base, { remote: false })
  mkdirSync(join(root, '.claude'))
  mkdirSync(join(root, 'shared'))
  writeFileSync(join(root, 'shared', 'settings.json'), '{\n  "env": { "A": "1" }\n}\n')
  symlinkSync('../shared/settings.json', join(root, '.claude', 'settings.json'))
  let r = cli(['init', '--no-ci'], { cwd: root })
  assert.equal(r.status, 0, r.stderr)
  assert.equal(readlinkSync(join(root, '.claude', 'settings.json')), '../shared/settings.json')
  assert.match(readFileSync(join(root, 'shared', 'settings.json'), 'utf8'), /hook session-start/)

  const other = makeRepo(base, { remote: false }).root
  const outside = join(dir, 'home-settings.json')
  writeFileSync(outside, '{}\n')
  mkdirSync(join(other, '.claude'))
  symlinkSync(outside, join(other, '.claude', 'settings.json'))
  const cfgBefore = readFileSync(join(other, '.agentlore', 'config.json'), 'utf8')
  r = cli(['init', '--no-ci'], { cwd: other })
  assert.equal(r.status, 2)
  assert.match(r.stderr, /symlink that leaves the repository: \.claude\/settings\.json; nothing was changed/)
  assert.equal(readFileSync(outside, 'utf8'), '{}\n')
  assert.equal(readFileSync(join(other, '.agentlore', 'config.json'), 'utf8'), cfgBefore)
  assert.equal(cli(['init', '--no-ci', '--no-hooks'], { cwd: other }).status, 0) // --no-hooks never touches it
})

// ------------------------------------------------------------------------------------------------ strays after a kill

const SLOW_GH = `#!${process.execPath}
const fs = require('fs')
const args = process.argv.slice(2)
if (args[0] === 'pr' && args[1] === 'list') { process.stdout.write('[]\\n'); process.exit(0) }
if (args[0] === 'label') { fs.writeFileSync(process.env.SLOW_GH_MARK, String(process.pid)); setTimeout(() => {}, Number(process.env.SLOW_GH_MS)) }
else process.exit(1)
`

/** Starts a detached background run whose `gh label create` (after the push, while the worktree exists) sleeps. @param {string} root @param {Record<string, string>} env @param {number} ms */
async function slowBackground(root, env, ms) {
  const bin = join(base, `slow-gh-${Date.now()}`)
  mkdirSync(bin)
  writeFileSync(join(bin, 'gh'), SLOW_GH, { mode: 0o755 })
  const mark = join(bin, 'sleeping')
  const child = spawn(process.execPath, [BIN, 'background', '--event', 'session-end', '--cwd', root], {
    cwd: root, detached: true, stdio: 'ignore',
    env: { ...process.env, ...env, PATH: `${bin}:${process.env.PATH}`, SLOW_GH_MARK: mark, SLOW_GH_MS: String(ms) },
  })
  const exited = new Promise((resolve) => child.on('exit', resolve))
  assert.ok(await waitFor(() => existsSync(mark), 20_000), 'the background run reached gh')
  return { child, exited }
}

/** @param {string} root */
const strays = (root) => ({
  worktrees: readdirSync(stateDir(root)).filter((f) => f.startsWith('wt-')).length,
  registered: git(['worktree', 'list', '--porcelain'], root).split('\n').filter((l) => l.startsWith('worktree ')).length - 1,
  lock: existsSync(lockFile(root)),
})

test('a background run killed with SIGKILL mid-run is cleaned up by the next run', posix, async () => {
  const { root, env } = makeRepo(base)
  addCandidate(root, candidate('Run the linter before committing', 'Run pnpm lint before every commit.'))
  const { child, exited } = await slowBackground(root, env, 30_000)
  assert.deepEqual(strays(root), { worktrees: 1, registered: 1, lock: true })
  process.kill(-/** @type {number} */ (child.pid), 'SIGKILL') // the run and its gh
  await exited
  assert.deepEqual(strays(root), { worktrees: 1, registered: 1, lock: true }, 'SIGKILL leaves everything behind')

  const r = cli(['background', '--event', 'session-end', '--cwd', root], { cwd: root, env })
  assert.deepEqual([r.status, r.stdout, r.stderr], [0, '', ''])
  assert.deepEqual(strays(root), { worktrees: 0, registered: 0, lock: false })
  const last = JSON.parse(readFileSync(join(stateDir(root), 'log.jsonl'), 'utf8').trim().split('\n').at(-1))
  assert.equal(last.skipped, undefined) // the dead run's lock was taken over
  assert.equal(last.event, 'session-end')
})

test('SIGTERM mid-run leaves no worktree and no lock behind', posix, async () => {
  const { root, env } = makeRepo(base)
  addCandidate(root, candidate('Keep migrations reversible', 'Every migration needs a down step.'))
  const { child, exited } = await slowBackground(root, env, 1500)
  process.kill(/** @type {number} */ (child.pid), 'SIGTERM')
  await exited
  assert.deepEqual(strays(root), { worktrees: 0, registered: 0, lock: false })
})

// ------------------------------------------------------------------------------------------------ promote and git hooks

test('a rejected push appends to the branch another run pushed first; never a -2 branch', () => {
  const { dir, root, bare, env } = makeRepo(base)
  const other = join(dir, 'other-clone')
  git(['clone', '-q', bare, other], dir)
  writeFileSync(join(other, '.agentlore', 'rules', 'keep-prs-small.md'),
    '---\nid: keep-prs-small\ntitle: Keep pull requests small\nstatus: approved\nseen: 1\nauthors: [Alice Example]\n---\nUnder 400 changed lines.\n')
  git(['add', '-A'], other)
  git(['commit', '-q', '-m', 'agentlore: 1 learning from Alice Example'], other)
  // the branch name promote will pick (this minute or the next two, in case the clock turns over)
  const names = [...new Set([0, 1, 2].map((m) => newBranchName('agentlore/', 'alice-example', new Date(Date.now() + m * 60_000))))]
  for (const b of names) git(['push', '-q', 'origin', `HEAD:refs/heads/${b}`], other)

  addCandidate(root, candidate('Run the linter before committing', 'Run pnpm lint before every commit.'))
  const r = cli(['promote'], { cwd: root, env })
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(remoteBranches(bare).filter((b) => b.startsWith('agentlore/')).sort(), [...names].sort())
  const creates = ghCalls(env).filter((a) => a[0] === 'pr' && a[1] === 'create')
  assert.equal(creates.length, 1)
  const head = creates[0][creates[0].indexOf('--head') + 1]
  assert.ok(names.includes(head))
  assert.ok(git(['show', `${head}:.agentlore/rules/run-the-linter-before-committing.md`], bare))
  assert.ok(git(['show', `${head}:.agentlore/rules/keep-prs-small.md`], bare))
  assert.equal(listCandidates(root).length, 0)
})

test("the user's git hooks never run in the temporary worktree, also when a merge conflict is resolved", posix, () => {
  const { root, env, dir } = makeRepo(base)
  addCandidate(root, candidate('Run the linter before committing', 'Run pnpm lint before every commit.'))
  assert.equal(cli(['promote'], { cwd: root, env }).status, 0)
  writeFileSync(join(root, '.agentlore', 'rules', 'small-prs.md'), '---\nid: small-prs\ntitle: Keep pull requests small\n---\n')
  compile(root, loadConfig(root))
  git(['add', '-A'], root)
  git(['commit', '-q', '-m', 'another agentlore PR merged'], root)
  git(['push', '-q', 'origin', 'main'], root)
  const marker = join(dir, 'hooks-ran')
  for (const h of ['post-checkout', 'post-merge', 'pre-commit', 'post-commit', 'reference-transaction', 'pre-push', 'post-rewrite']) {
    writeFileSync(join(root, '.git', 'hooks', h), `#!/bin/sh\necho ${h} >> '${marker}'\n`, { mode: 0o755 })
  }
  addCandidate(root, candidate('Keep migrations reversible', 'Every database migration needs a working down step.'))
  const r = cli(['promote'], { cwd: root, env })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /added 1 learning/)
  assert.equal(existsSync(marker) ? readFileSync(marker, 'utf8') : '', '')
})

// ------------------------------------------------------------------------------------------------ settings.json

test('settings.json edits keep every other byte: CRLF, numbers, duplicate keys, empty arrays, layout', () => {
  const inputs = [
    '{\r\n  "big": 12345678901234567890,\r\n  "ratio": 1.0,\r\n  "dup": 1,\r\n  "dup": 2,\r\n  "permissions": { "allow": [], "deny": ["Bash(rm:*)"] },\r\n  "hooks": {\r\n    "PreToolUse": []\r\n  }\r\n}\r\n',
    '{"permissions":{"allow":["Bash(ls:*)"]},"hooks":{"SessionStart":[{"matcher":"startup","hooks":[{"type":"command","command":"echo hi"}]}]}}',
    '{\n    "env": {\n        "A": "1"\n    },\n    "hooks": {\n        "SessionStart": [],\n        "Stop": [ { "hooks": [] } ]\n    }\n}',
    '﻿{\n\t"model": "x"\n}\n',
    '{}',
    '{\n  "hooks": null\n}\n',
  ]
  for (const text of inputs) {
    const installed = /** @type {string} */ (installHooks(text, V))
    const data = JSON.parse(installed.replace(/^﻿/, ''))
    assert.equal(data.hooks.SessionStart.at(-1).hooks[0].command, hookCommand(V, 'session-start'), text)
    assert.equal(data.hooks.SessionEnd.at(-1).hooks[0].command, hookCommand(V, 'session-end'), text)
    assert.equal(installHooks(installed, V), null, 'a second run changes nothing')
    if (text.includes('\r\n')) assert.doesNotMatch(installed, /[^\r]\n/, 'CRLF stays CRLF')
    for (const kept of ['12345678901234567890', '1.0', '"dup": 1', '"dup": 2', '"allow": []', '"PreToolUse": []', '"hooks": []', '﻿']) {
      if (text.includes(kept)) assert.ok(installed.includes(kept), `${kept} is kept`)
    }
    const back = removeHooks(installed)
    // uninstall restores the original bytes, except a "hooks" or event list that only agentlore's entries filled
    if (!/"SessionStart": \[\]|"hooks": null|^\{\}$/.test(text)) assert.equal(back, text)
    else assert.ok(back !== null && !/agentlore/.test(back))
  }
  // an entry an earlier init installed (old shape, older or same version) is upgraded; a newer agentlore's is left alone
  const old = JSON.stringify({ hooks: {
    SessionStart: [{ hooks: [{ type: 'command', command: `npx -y @samthebuilder/agentlore@${V} hook session-start`, timeout: 15 }] }],
    SessionEnd: [{ hooks: [{ type: 'command', command: 'npx -y @samthebuilder/agentlore@999.0.0 hook session-end', timeout: 15 }] }],
  } }, null, 2) + '\n'
  const up = JSON.parse(/** @type {string} */ (installHooks(old, V)))
  assert.equal(up.hooks.SessionStart[0].hooks[0].command, hookCommand(V, 'session-start'))
  assert.equal(up.hooks.SessionEnd[0].hooks[0].command, 'npx -y @samthebuilder/agentlore@999.0.0 hook session-end')
  assert.throws(() => installHooks('{"hooks": []}', V), /"hooks" is not an object/)
  assert.throws(() => installHooks('[1]', V), /is not a JSON object/)
})

test('init then uninstall leaves a CRLF settings.json byte for byte as it was; an edited workflow stays', () => {
  const { root } = makeRepo(base, { remote: false })
  const original = '{\r\n    "permissions": { "allow": ["Bash(ls:*)"] },\r\n    "n": 1.0,\r\n    "empty": [],\r\n    "hooks": { "Stop": [] }\r\n}\r\n'
  mkdirSync(join(root, '.claude'))
  writeFileSync(join(root, '.claude', 'settings.json'), original)
  assert.equal(cli(['init'], { cwd: root }).status, 0)
  const wf = join(root, '.github', 'workflows', 'agentlore.yml')
  writeFileSync(wf, readFileSync(wf, 'utf8').replace(/\n/g, '\r\n').replaceAll(`@samthebuilder/agentlore@${V}`, '@samthebuilder/agentlore@0.0.9')) // another pin: still generated
  let r = cli(['uninstall'], { cwd: root })
  assert.equal(r.status, 0, r.stderr)
  assert.equal(readFileSync(join(root, '.claude', 'settings.json'), 'utf8'), original)
  assert.equal(existsSync(wf), false)

  assert.equal(cli(['init'], { cwd: root }).status, 0)
  writeFileSync(wf, readFileSync(wf, 'utf8') + '# my own step\n')
  r = cli(['uninstall'], { cwd: root })
  assert.equal(r.status, 0, r.stderr)
  assert.ok(existsSync(wf))
  assert.match(r.stdout, /left \.github\/workflows\/agentlore\.yml: it differs from the one init writes/)
})

test('uninstall never deletes through a directory symlink that leaves the repo', posix, () => {
  const { root, dir } = makeRepo(base, { remote: false })
  const outside = join(dir, 'cursor-rules-elsewhere')
  mkdirSync(outside)
  writeFileSync(join(outside, 'agentlore.mdc'), 'not yours\n')
  mkdirSync(join(root, '.cursor'))
  symlinkSync(outside, join(root, '.cursor', 'rules'))
  const r = cli(['uninstall'], { cwd: root })
  assert.equal(r.status, 0, r.stderr)
  assert.equal(readFileSync(join(outside, 'agentlore.mdc'), 'utf8'), 'not yours\n')
  assert.match(r.stdout, /left \.cursor\/rules: refusing to write through a symlink/)
})

// ------------------------------------------------------------------------------------------------ the hook command

test('the installed hook command is silent and exits 0 when npx fails, and passes SessionStart JSON through', posix, () => {
  const { root } = makeRepo(base, { remote: false })
  assert.equal(cli(['init', '--no-ci'], { cwd: root }).status, 0)
  const settings = JSON.parse(readFileSync(join(root, '.claude', 'settings.json'), 'utf8'))
  const command = settings.hooks.SessionStart[0].hooks[0].command
  assert.equal(command, `npx -y @samthebuilder/agentlore@${V} hook session-start 2>/dev/null || true`)

  const bin = join(base, `npx-${Date.now()}`)
  mkdirSync(bin)
  const sh = (/** @type {string} */ npx) => {
    writeFileSync(join(bin, 'npx'), npx, { mode: 0o755 })
    return spawnSync('/bin/sh', ['-c', command], { cwd: root, encoding: 'utf8', input: JSON.stringify({ cwd: root }), env: { ...process.env, PATH: `${bin}:/usr/bin:/bin` } })
  }
  const offline = sh('#!/bin/sh\necho "npm error code ENOTFOUND registry.npmjs.org" >&2\nexit 1\n')
  assert.deepEqual([offline.status, offline.stdout, offline.stderr], [0, '', ''])

  writeFileSync(join(root, '.agentlore', 'rules', 'small-prs.md'), '---\nid: small-prs\ntitle: Keep pull requests small\n---\n')
  const online = sh(`#!/bin/sh\nshift 2\nexec '${process.execPath}' '${BIN}' "$@"\n`) // drops "-y @samthebuilder/agentlore@<ver>"
  assert.equal(online.status, 0)
  assert.match(JSON.parse(online.stdout).hookSpecificOutput.additionalContext, /Keep pull requests small/)
})

// ------------------------------------------------------------------------------------------------ privacy opt-in

test('transcripts and includeUserLevel need the team config AND the developer\'s local opt-in', () => {
  const { root } = makeRepo(base, { remote: false, config: { capture: { transcripts: true, includeUserLevel: true } } })
  const local = join(/** @type {string} */ (process.env.AGENTLORE_HOME), 'config.json')
  const shared = { capture: { transcripts: true, includeUserLevel: true } }
  try {
    assert.equal(privacyOptIn(shared, 'transcripts'), false, 'the shared config alone is not enough')
    assert.equal(loadConfig(root).capture.transcripts, false)
    assert.equal(loadConfig(root).capture.includeUserLevel, false)
    mkdirSync(join(local, '..'), { recursive: true })
    writeFileSync(local, JSON.stringify({ capture: { transcripts: true } }))
    assert.equal(privacyOptIn(shared, 'transcripts'), true)
    assert.equal(privacyOptIn(shared, 'includeUserLevel'), false)
    assert.equal(loadConfig(root).capture.transcripts, true)
    assert.equal(privacyOptIn({ capture: { transcripts: false } }, 'transcripts'), false, 'a local opt-in alone is not enough')
    process.env.AGENTLORE_TRANSCRIPTS = '0'
    assert.equal(privacyOptIn(shared, 'transcripts'), false, '=0 turns it off whatever the file says')
    process.env.AGENTLORE_INCLUDE_USER_LEVEL = '1'
    assert.equal(loadConfig(root).capture.includeUserLevel, true)
  } finally {
    rmSync(local, { force: true })
    delete process.env.AGENTLORE_TRANSCRIPTS
    delete process.env.AGENTLORE_INCLUDE_USER_LEVEL
  }
})
