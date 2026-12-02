import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { cli, git, isolate, makeRepo, waitFor } from './loop-helpers.js'
import { stateDir } from '../src/paths.js'
import { CONFLICT_HEADER, STALE_HEADER, parsePayload, readStdin, sessionStart, syncPostCommitHook } from '../src/commands/hook.js'

const { base } = isolate('hook')

/** @param {string} cwd @param {Record<string, any>} [extra] */
const endPayload = (cwd, extra = {}) =>
  JSON.stringify({ session_id: 's1', transcript_path: join(cwd, 'transcript.jsonl'), cwd, hook_event_name: 'SessionEnd', reason: 'other', ...extra })

test('hook session-end returns in under 300 ms, silently, inside a non-repo dir', () => {
  const dir = join(base, 'not-a-repo')
  mkdirSync(dir)
  const runs = [0, 1, 2].map(() => cli(['hook', 'session-end'], { cwd: dir, input: endPayload(dir) }))
  for (const r of runs) assert.deepEqual([r.status, r.stdout, r.stderr], [0, '', ''])
  assert.ok(Math.min(...runs.map((r) => r.ms)) < 300, `took ${runs.map((r) => r.ms).join(', ')} ms`)
})

test('hooks exit 0 silently on empty, invalid or missing input and unknown events', () => {
  const { root } = makeRepo(base, { remote: false })
  for (const [args, input] of [[['hook', 'session-end'], ''], [['hook', 'session-end'], 'not json'], [['hook', 'session-start'], '[1,2'], [['hook', 'nope'], ''], [['hook'], '']]) {
    const r = cli(args, { cwd: root, input })
    assert.deepEqual([r.status, r.stdout, r.stderr], [0, '', ''], `${args.join(' ')} <<< ${input}`)
  }
})

test('hooks exit at once inside a nested claude -p (AGENTLORE_NESTED)', () => {
  const { root } = makeRepo(base, { remote: false })
  writeFileSync(join(root, '.agentlore', 'rules', 'small-prs.md'), '---\nid: small-prs\ntitle: Keep pull requests small\n---\n')
  const env = { AGENTLORE_NESTED: '1' }
  const start = cli(['hook', 'session-start'], { cwd: root, input: JSON.stringify({ cwd: root }), env })
  assert.deepEqual([start.status, start.stdout, start.stderr], [0, '', '']) // stale targets, but no output
  const end = cli(['hook', 'session-end'], { cwd: root, input: endPayload(root), env })
  assert.deepEqual([end.status, end.stdout, end.stderr], [0, '', ''])
  const bg = cli(['background', '--event', 'session-end', '--cwd', root], { cwd: root, env })
  assert.deepEqual([bg.status, bg.stdout, bg.stderr], [0, '', ''])
  assert.equal(existsSync(join(stateDir(root), 'log.jsonl')), false)
})

test('session-end in a set-up repo starts a detached background run and returns at once', async () => {
  const { root } = makeRepo(base, { remote: false })
  const r = cli(['hook', 'session-end'], { cwd: root, input: endPayload(root) })
  assert.deepEqual([r.status, r.stdout, r.stderr], [0, '', ''])
  assert.ok(r.ms < 1000, `took ${r.ms} ms`)
  const log = join(stateDir(root), 'log.jsonl')
  const line = await waitFor(() => existsSync(log) && readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).find((e) => e.event === 'session-end'))
  assert.ok(line, 'the background run wrote log.jsonl')
  assert.equal(line.promote, 'nothing') // empty inbox
  await waitFor(() => !existsSync(join(stateDir(root), 'lock')))
})

/** @param {string} stdout @returns {string} */
const contextOf = (stdout) => {
  const json = JSON.parse(stdout)
  assert.deepEqual(Object.keys(json), ['hookSpecificOutput'])
  assert.equal(json.hookSpecificOutput.hookEventName, 'SessionStart')
  return json.hookSpecificOutput.additionalContext
}

test('session-start with up-to-date targets prints nothing', () => {
  const { root } = makeRepo(base, { remote: false })
  const r = cli(['hook', 'session-start'], { cwd: root, input: JSON.stringify({ cwd: root, hook_event_name: 'SessionStart', source: 'startup' }) })
  assert.deepEqual([r.status, r.stdout, r.stderr], [0, '', ''])
})

test('session-start with stale targets injects the fresh team block and writes nothing', () => {
  const { root } = makeRepo(base, { remote: false })
  writeFileSync(join(root, '.agentlore', 'rules', 'small-prs.md'), '---\nid: small-prs\ntitle: Keep pull requests small\n---\nUnder 400 changed lines.\n')
  const files = ['CLAUDE.md', 'AGENTS.md'].map((f) => readFileSync(join(root, f), 'utf8'))
  const status = git(['status', '--porcelain', '--untracked-files=all'], root)
  const payload = JSON.stringify({ session_id: 's1', transcript_path: '/x.jsonl', cwd: root, hook_event_name: 'SessionStart', source: 'startup' })
  const r = cli(['hook', 'session-start'], { cwd: root, input: payload })
  assert.equal(r.status, 0)
  assert.equal(r.stderr, '')
  assert.ok(r.ms < 1500, `took ${r.ms} ms`)
  const ctx = contextOf(r.stdout)
  const lines = ctx.split('\n')
  assert.equal(lines[0], 'agentlore: the team context below is newer than your local CLAUDE.md')
  assert.equal(lines[1], '# Team context')
  assert.match(ctx, /- Keep pull requests small\. Under 400 changed lines\./)
  assert.match(ctx, /- Use pnpm, not npm\./)
  // nothing on disk changed
  assert.deepEqual(['CLAUDE.md', 'AGENTS.md'].map((f) => readFileSync(join(root, f), 'utf8')), files)
  assert.equal(git(['status', '--porcelain', '--untracked-files=all'], root), status)
})

test('the injected block is capped to budget.maxLines', () => {
  const { root } = makeRepo(base, { remote: false, config: { budget: { maxLines: 5 } } })
  for (let i = 0; i < 10; i++) writeFileSync(join(root, '.agentlore', 'rules', `rule-${i}.md`), `---\nid: rule-${i}\ntitle: Rule number ${i}\n---\n`)
  const r = cli(['hook', 'session-start'], { cwd: root, input: JSON.stringify({ cwd: root }) })
  const lines = contextOf(r.stdout).split('\n')
  assert.equal(lines.length, 1 + 5)
  assert.match(lines[5], /^\(\d+ more lines in \.agentlore\/\)$/)
})

test('session-start uses the payload cwd and skips repos without .agentlore', () => {
  const { root } = makeRepo(base, { remote: false })
  writeFileSync(join(root, '.agentlore', 'rules', 'small-prs.md'), '---\nid: small-prs\ntitle: Keep pull requests small\n---\n')
  const elsewhere = join(base, 'elsewhere')
  mkdirSync(elsewhere, { recursive: true })
  const r = cli(['hook', 'session-start'], { cwd: elsewhere, input: JSON.stringify({ cwd: root, hook_event_name: 'SessionStart', source: 'resume' }) })
  assert.equal(r.status, 0)
  assert.match(contextOf(r.stdout), /Keep pull requests small/)
  assert.doesNotMatch(readFileSync(join(root, 'CLAUDE.md'), 'utf8'), /Keep pull requests small/)

  const plain = join(base, 'plain-repo')
  mkdirSync(plain)
  git(['init', '-q'], plain)
  const p = cli(['hook', 'session-start'], { cwd: plain, input: JSON.stringify({ cwd: plain }) })
  assert.deepEqual([p.status, p.stdout, p.stderr], [0, '', ''])
  assert.equal(existsSync(join(plain, 'CLAUDE.md')), false)
})

test('drift conflicts from conflictsForSession go into additionalContext, next to a stale block', async () => {
  const { root } = makeRepo(base, { remote: false })
  const conflict = { message: 'CLAUDE.local.md says "use npm"; the team rule says "Use pnpm, not npm"' }
  /** @param {(root: string, config: any) => any} fn */
  const drift = (fn) => async () => ({ conflictsForSession: fn })

  // every conflict line starts with "agentlore:" (not doubled), at most 3 of them
  const ctx = contextOf(await sessionStart(root, { loadDrift: drift(() => [conflict, 'agentlore: already prefixed', 'third', 'fourth']) }))
  assert.equal(ctx, `${CONFLICT_HEADER}\nagentlore: ${conflict.message}\nagentlore: already prefixed\nagentlore: third`)

  writeFileSync(join(root, '.agentlore', 'rules', 'small-prs.md'), '---\nid: small-prs\ntitle: Keep pull requests small\n---\n')
  const both = contextOf(await sessionStart(root, { loadDrift: drift(async () => ['use npm conflicts with use pnpm']) }))
  assert.ok(both.startsWith(`${STALE_HEADER}\n# Team context\n`))
  assert.ok(both.endsWith(`\n\n${CONFLICT_HEADER}\nagentlore: use npm conflicts with use pnpm`))
  rmSync(join(root, '.agentlore', 'rules', 'small-prs.md'))

  assert.equal(await sessionStart(root, { loadDrift: drift(() => []) }), '')
  assert.equal(await sessionStart(root, { loadDrift: async () => { throw new Error('missing') } }), '')
  assert.equal(await sessionStart(root, { loadDrift: async () => ({ run: async () => 2 }) }), '') // no conflictsForSession export
  assert.equal(await sessionStart(root, { loadDrift: drift(() => { throw new Error('boom') }) }), '')
  const late = drift(() => new Promise((r) => setTimeout(() => r(['late']), 2000).unref()))
  assert.equal(await sessionStart(root, { deadline: Date.now() + 100, loadDrift: late }), '')
})

test('hook session-start reports a real drift conflict from CLAUDE.local.md', () => {
  const { root } = makeRepo(base, { remote: false })
  writeFileSync(join(root, 'CLAUDE.local.md'), 'Always use npm when installing packages.\n')
  const r = cli(['hook', 'session-start'], { cwd: root, input: JSON.stringify({ cwd: root, hook_event_name: 'SessionStart', source: 'startup' }) })
  assert.equal(r.status, 0)
  assert.equal(r.stderr, '')
  assert.ok(r.ms < 1500, `took ${r.ms} ms`)
  const lines = contextOf(r.stdout).split('\n')
  assert.equal(lines[0], CONFLICT_HEADER)
  assert.match(lines[1], /^agentlore: CLAUDE\.local\.md:1 ".*" contradicts team rule "Use pnpm, not npm" \(\.agentlore\/rules\/use-pnpm\.md\)$/)
})

test('session-start installs the git post-commit hook when enabled, chains the old one, and removes it when disabled', async () => {
  const { root, dir } = makeRepo(base, { remote: false, config: { hooks: { gitPostCommit: true } } })
  const hooks = join(root, '.git', 'hooks')
  const marker = join(dir, 'prev-ran')
  const original = `#!/bin/sh\necho ran >> '${marker}'\n`
  writeFileSync(join(hooks, 'post-commit'), original, { mode: 0o755 })

  let r = cli(['hook', 'session-start'], { cwd: root, input: '' })
  assert.deepEqual([r.status, r.stdout, r.stderr], [0, '', ''])
  const installed = readFileSync(join(hooks, 'post-commit'), 'utf8')
  assert.match(installed, /# agentlore:post-commit/)
  assert.equal(readFileSync(join(hooks, 'post-commit.agentlore-prev'), 'utf8'), original)
  assert.equal(await syncPostCommitHook(root, true), 'unchanged') // idempotent
  assert.equal(readFileSync(join(hooks, 'post-commit'), 'utf8'), installed)

  git(['commit', '-q', '--allow-empty', '-m', 'test'], root)
  assert.equal(readFileSync(marker, 'utf8'), 'ran\n')
  const log = join(stateDir(root), 'log.jsonl')
  assert.ok(await waitFor(() => existsSync(log) && readFileSync(log, 'utf8').includes('"post-commit"')), 'post-commit started a background run')
  await waitFor(() => !existsSync(join(stateDir(root), 'lock')))

  writeFileSync(join(root, '.agentlore', 'config.json'), JSON.stringify({ version: 1, targets: ['claude', 'agents'], hooks: { gitPostCommit: false } }))
  r = cli(['hook', 'session-start'], { cwd: root, input: '' })
  assert.equal(r.status, 0)
  assert.equal(readFileSync(join(hooks, 'post-commit'), 'utf8'), original)
  assert.equal(existsSync(join(hooks, 'post-commit.agentlore-prev')), false)
})

test('readStdin gives up after the timeout on an open stream; parsePayload tolerates junk', async () => {
  const s = new PassThrough()
  const t = Date.now()
  assert.equal(await readStdin(s, 100), '')
  assert.ok(Date.now() - t < 1000)
  const s2 = new PassThrough()
  setTimeout(() => s2.end('{"cwd":"/x"}'), 10)
  assert.equal(await readStdin(s2, 500), '{"cwd":"/x"}')
  assert.deepEqual(parsePayload(''), {})
  assert.deepEqual(parsePayload('null'), {})
  assert.deepEqual(parsePayload('[1]'), {})
  assert.deepEqual(parsePayload('{"reason":"other"}'), { reason: 'other' })
})
