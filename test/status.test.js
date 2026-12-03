// agentlore status: not set up, paused, why auto-promote does not run, and the real state of the last PR.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { addCandidate, loadState, saveState } from '../src/inbox.js'
import { agentloreHome, stateDir } from '../src/paths.js'
import { splitRunError } from '../src/commands/status.js'
import { candidate, cli, git, isolate, makeRepo } from './loop-helpers.js'

const { base } = isolate('status')
process.env.CODEX_HOME = join(base, 'home', '.codex')

/** A PATH with git and which but no gh. */
const NO_GH = join(base, 'no-gh-bin')
mkdirSync(NO_GH)
for (const bin of ['git', 'which']) {
  const at = spawnSync('which', [bin], { encoding: 'utf8' }).stdout.trim()
  symlinkSync(at, join(NO_GH, bin))
}

/** A gh that answers `pr view --json state` with $FAKE_PR_STATE (or fails, hangs, or prints garbage). */
const STATE_GH = join(base, 'state-gh-bin')
mkdirSync(STATE_GH)
writeFileSync(join(STATE_GH, 'gh'), `#!${process.execPath}
const fs = require('fs')
const args = process.argv.slice(2)
if (process.env.FAKE_GH_LOG) fs.appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify(args) + '\\n')
const mode = process.env.FAKE_PR_STATE || 'OPEN'
if (mode === 'hang') setTimeout(() => {}, 60000)
else if (mode === 'fail') { process.stderr.write('HTTP 502: Bad Gateway\\n'); process.exit(1) }
else if (mode === 'garbage') process.stdout.write('not json\\n')
else if (args[0] === 'pr' && args[1] === 'view') process.stdout.write(JSON.stringify({ state: mode }) + '\\n')
`, { mode: 0o755 })
const withStateGh = (/** @type {string} */ state) => ({ PATH: `${STATE_GH}:${process.env.PATH}`, FAKE_PR_STATE: state })

/** @param {string} root @param {Record<string, string>} [env] */
const status = (root, env = {}) => {
  const r = cli(['status'], { cwd: root, env })
  assert.equal(r.status, 0, r.stderr)
  return r.stdout
}
/** @param {string} root @param {Record<string, string>} [env] */
const statusJson = (root, env = {}) => JSON.parse(cli(['status', '--json'], { cwd: root, env }).stdout)
/** @param {string} root */
const logLines = (root) => readFileSync(join(stateDir(root), 'log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))

test('outside an initialized repo, status says so and stops', () => {
  const root = join(base, 'plain-repo')
  mkdirSync(root)
  git(['init', '-q', '-b', 'main'], root)
  const stateRoot = join(agentloreHome(), 'state')
  const before = existsSync(stateRoot) ? readdirSync(stateRoot).length : 0
  const r = cli(['status'], { cwd: root })
  assert.equal(r.status, 0)
  assert.equal(r.stdout, 'agentlore: not set up in this repo; run `npx @samthebuilder/agentlore init`\n')
  assert.equal(r.stderr, '')
  assert.deepEqual(JSON.parse(cli(['status', '--json'], { cwd: root }).stdout), { initialized: false })
  assert.equal(existsSync(stateRoot) ? readdirSync(stateRoot).length : 0, before) // no state dir for a repo without agentlore

  mkdirSync(join(root, '.agentlore'))
  writeFileSync(join(root, '.agentlore', 'config.json'), '{ not json')
  const bad = cli(['status'], { cwd: root })
  assert.equal(bad.status, 2)
  assert.match(bad.stderr, /config\.json is not valid JSON/)
})

test('status shows when you paused agentlore, also through AGENTLORE_AUTO=0', () => {
  const { root, env } = makeRepo(base)
  addCandidate(root, candidate('Run the linter before committing', 'Run pnpm lint before every commit.'))
  assert.match(status(root, env), /^inbox: 1 learning waiting; auto-promote at the next session end$/m)

  assert.equal(cli(['pause'], { cwd: root, env }).status, 0)
  assert.match(status(root, env), /^inbox: 1 learning waiting; paused for you \(agentlore resume\)$/m)
  let j = statusJson(root, env)
  assert.equal(j.paused, true)
  assert.equal(j.pausedBy, 'agentlore pause')
  assert.ok(j.pausedAt)
  assert.equal(j.blocked, 'paused')
  assert.equal(j.nextAutoPromote, null)

  cli(['resume'], { cwd: root, env })
  assert.equal(statusJson(root, env).paused, false)

  const off = { ...env, AGENTLORE_AUTO: '0' }
  assert.match(status(root, off), /paused for you \(AGENTLORE_AUTO=0 is set in your environment; unset it to resume\)/)
  j = statusJson(root, off)
  assert.deepEqual([j.paused, j.pausedBy], [true, 'AGENTLORE_AUTO=0'])
  // resume cannot undo the environment, and says so instead of "not paused".
  const r = cli(['resume'], { cwd: root, env: off })
  assert.match(r.stdout, /still paused: AGENTLORE_AUTO=0 is set in your environment; unset it to resume/)
  cli(['pause'], { cwd: root, env })
  assert.match(status(root, off), /paused for you \(agentlore resume; also unset AGENTLORE_AUTO=0\)/)
})

test('status says auto-promote was skipped because gh is missing, until gh is there', () => {
  const { root, env } = makeRepo(base)
  addCandidate(root, candidate('Run the linter before committing', 'Run pnpm lint before every commit.'))
  const noGh = { ...env, PATH: NO_GH }
  const run = cli(['background', '--event', 'session-end', '--cwd', root], { cwd: root, env: noGh })
  assert.deepEqual([run.status, run.stdout, run.stderr], [0, '', ''])
  assert.equal(logLines(root).at(-1).promote, 'skipped: gh not found')

  const text = status(root, noGh)
  assert.match(text, /^inbox: 1 learning waiting; auto-promote skipped: gh not found \(install the GitHub CLI or run agentlore promote\)$/m)
  assert.match(text, /^last run: .* session-end, captured 0, promoted 0$/m)
  const j = statusJson(root, noGh)
  assert.equal(j.blocked, 'skipped')
  assert.match(j.autoPromoteNote, /gh not found/)
  // With gh on PATH again the next session end can promote: no stale warning.
  assert.match(status(root, env), /^inbox: 1 learning waiting; auto-promote at the next session end$/m)
})

test('status says why auto-promote failed and when it tries again, without repeating the error', () => {
  const { root, env } = makeRepo(base)
  // An origin that cannot be fetched. (Set before anything touches the state: its directory name depends on origin.)
  git(['remote', 'set-url', 'origin', join(base, 'gone', 'origin.git')], root)
  addCandidate(root, candidate('Run the linter before committing', 'Run pnpm lint before every commit.'))
  cli(['background', '--event', 'session-end', '--cwd', root], { cwd: root, env })
  const entry = logLines(root).at(-1)
  assert.equal(entry.promote, 'error')
  assert.match(entry.error, /^promote: could not fetch origin\/main/)

  const text = status(root, env)
  assert.match(text, /^inbox: 1 learning waiting; auto-promote failed: could not fetch origin\/main: .*\(next try after \d{4}-\d\d-\d\d \d\d:\d\d UTC, or run agentlore promote\)$/m)
  assert.match(text, /^last run: .* session-end, captured 0, promoted 0$/m) // the error is not printed twice
  const j = statusJson(root, env)
  assert.equal(j.blocked, 'failed')
  assert.ok(Date.parse(j.nextAutoPromote) > Date.now() + 50 * 60_000) // the hour of backoff after an error
  assert.ok(j.lastError?.message)

  // Once the error is cleared (a promote succeeded), the old log line no longer counts as a failure.
  const s = loadState(root)
  delete /** @type {any} */ (s).promoteError
  saveState(root, s)
  assert.match(status(root, env), /^inbox: 1 learning waiting; auto-promote at the next session end$/m)
})

test('status says it is waiting for .agentlore/ to reach origin/main', () => {
  const { root, bare, env } = makeRepo(base)
  // origin/main without .agentlore/: init was committed here but has not been pushed or merged yet.
  const empty = git(['mktree'], root)
  const commit = git(['commit-tree', empty, '-m', 'start'], root)
  git(['push', '-q', '--force', 'origin', `${commit}:refs/heads/main`], root)
  git(['fetch', '-q', 'origin'], root)
  assert.match(status(root, env), /^inbox: 0 learnings waiting; waiting for \.agentlore\/ to reach origin\/main \(push it, or merge the PR that adds it\)$/m)

  addCandidate(root, candidate('Run the linter before committing', 'Run pnpm lint before every commit.'))
  cli(['background', '--event', 'session-end', '--cwd', root], { cwd: root, env })
  assert.match(logLines(root).at(-1).error, /not set up on origin\/main yet/)
  let text = status(root, env)
  assert.match(text, /waiting for \.agentlore\/ to reach origin\/main/)
  assert.doesNotMatch(text, /failed/)
  assert.match(text, /^last run: .* session-end, captured 0, promoted 0$/m)
  let j = statusJson(root, env)
  assert.deepEqual([j.blocked, j.waitingFor], ['waiting', 'origin/main'])

  // Without a remote-tracking ref (never fetched), the last promote error tells.
  git(['update-ref', '-d', 'refs/remotes/origin/main'], root)
  assert.equal(statusJson(root, env).waitingFor, 'origin/main')

  // Once .agentlore/ is on origin/main, nothing is waiting.
  git(['push', '-q', '--force', 'origin', 'HEAD:refs/heads/main'], root)
  git(['fetch', '-q', 'origin'], root)
  const s = loadState(root)
  delete /** @type {any} */ (s).promoteError
  saveState(root, s)
  j = statusJson(root, env)
  assert.equal(j.waitingFor, null)
  assert.equal(j.blocked, null)
  assert.ok(bare)
})

test('status shows the real state of the last PR when gh is there, and never fails because of gh', () => {
  const { root, env } = makeRepo(base)
  const url = 'https://github.com/acme/app/pull/42'
  saveState(root, { ...loadState(root), openPr: url, openBranch: 'agentlore/alice-example-20261203-0653', lastPromote: new Date().toISOString() })

  assert.match(status(root, { ...env, ...withStateGh('OPEN') }), /^open PR: https:\/\/github\.com\/acme\/app\/pull\/42$/m)
  assert.match(status(root, { ...env, ...withStateGh('MERGED') }), /^last PR merged: https:\/\/github\.com\/acme\/app\/pull\/42$/m)
  assert.match(status(root, { ...env, ...withStateGh('CLOSED') }), /^last PR closed without merging: https:\/\/github\.com\/acme\/app\/pull\/42$/m)
  assert.equal(statusJson(root, { ...env, ...withStateGh('MERGED') }).prState, 'merged')
  for (const broken of ['fail', 'garbage']) {
    assert.match(status(root, { ...env, ...withStateGh(broken) }), /^last PR opened: https:\/\/github\.com\/acme\/app\/pull\/42$/m, broken)
  }
  const noGh = status(root, { ...env, PATH: NO_GH })
  assert.match(noGh, /^last PR opened: https:\/\/github\.com\/acme\/app\/pull\/42$/m)
  assert.equal(statusJson(root, { ...env, PATH: NO_GH }).prState, null)

  // A gh that hangs is cut off after a few seconds.
  const t = Date.now()
  const slow = cli(['status'], { cwd: root, env: { ...env, ...withStateGh('hang') } })
  assert.equal(slow.status, 0)
  assert.match(slow.stdout, /^last PR opened: /m)
  assert.ok(Date.now() - t < 9000, `status took ${Date.now() - t} ms`)
})

test('splitRunError separates the promote error from the rest of a logged run', () => {
  assert.deepEqual(splitRunError({ error: 'promote: could not fetch origin/main: x' }), { promote: 'could not fetch origin/main: x', other: '' })
  assert.deepEqual(splitRunError({ error: 'capture exited 2; promote: gh pr create failed: y; z' }), { promote: 'gh pr create failed: y; z', other: 'capture exited 2' })
  assert.deepEqual(splitRunError({ error: 'timeout after 9 minutes' }), { promote: '', other: 'timeout after 9 minutes' })
  assert.deepEqual(splitRunError({ error: null }), { promote: '', other: '' })
  assert.deepEqual(splitRunError(null), { promote: '', other: '' })
})
