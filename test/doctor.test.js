// agentlore doctor: one test per check, against repositories in a temp dir and the fake gh (never the GitHub API).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PACKAGE, version } from '../src/cli.js'
import { SLOW_HOOK_MS, TIMEOUT_MS, githubRepo, judgeHookRun, nodeCheck, versionCheck } from '../src/commands/doctor.js'
import { workflowText } from '../src/commands/init.js'
import { loadState, logRun, saveState } from '../src/inbox.js'
import { stateDir } from '../src/paths.js'
import { hookCommand, installHooks } from '../src/settings.js'
import { cli, ghCalls, git, isolate, makeRepo } from './loop-helpers.js'

const { base } = isolate('doctor')
process.env.CODEX_HOME = join(base, 'home', '.codex')
const VER = version()
const IDS = ['node', 'repo', 'config', 'base', 'hooks', 'hook-run', 'hook-version', 'gh', 'workflow', 'actions-pr', 'paused', 'privacy', 'last-run']

/** A directory of symlinks to the named programs, for a PATH that lacks the others. @param {string} name @param {string[]} bins */
function pathWith(name, bins) {
  const dir = join(base, name)
  mkdirSync(dir)
  for (const bin of bins) {
    const at = bin === 'node' ? process.execPath : spawnSync('which', [bin], { encoding: 'utf8' }).stdout.trim()
    symlinkSync(at, join(dir, bin))
  }
  return dir
}
/** git and which, but no gh, node or claude. */
const NO_GH = pathWith('no-gh-bin', ['git', 'which'])

/** @param {string} root @param {string} message */
function commitAll(root, message) {
  git(['add', '-A'], root)
  git(['commit', '-q', '-m', message], root)
}

/**
 * A repository set up the way init leaves it after the setup PR merged: hooks and workflow committed and pushed; the
 * fake gh is logged in and the repository lets Actions open pull requests.
 * @param {{ remote?: boolean, config?: Record<string, any>, local?: boolean }} [opts]
 */
function healthy(opts = {}) {
  const r = makeRepo(base, opts)
  mkdirSync(join(r.root, '.claude'), { recursive: true })
  writeFileSync(join(r.root, '.claude', 'settings.json'), /** @type {string} */ (installHooks(null, VER, { local: opts.local })))
  mkdirSync(join(r.root, '.github', 'workflows'), { recursive: true })
  writeFileSync(join(r.root, '.github', 'workflows', 'agentlore.yml'), workflowText(VER))
  commitAll(r.root, 'hooks and workflow')
  if (opts.remote !== false) git(['push', '-q', 'origin', 'main'], r.root)
  return { ...r, env: { ...r.env, FAKE_GH_ACTIONS_PR: 'on' } }
}

/**
 * Runs `agentlore doctor --json`. @param {string} root @param {Record<string, string>} [env]
 * @returns {{ status: number|null, ok: boolean, checks: Array<{ id: string, level: string, message: string, fix: string|null }>, check: (id: string) => any }}
 */
function doctor(root, env = {}) {
  const r = cli(['doctor', '--json'], { cwd: root, env })
  assert.equal(r.stderr, '')
  const out = JSON.parse(r.stdout)
  return { status: r.status, ...out, check: (id) => out.checks.find((/** @type {any} */ c) => c.id === id) }
}

test('a healthy repository passes every check: one line each, nothing written, no token printed', () => {
  const { root, env } = healthy()
  const r = cli(['doctor'], { cwd: root, env })
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.equal(r.stderr, '')
  const lines = r.stdout.trim().split('\n')
  assert.equal(lines.length, IDS.length)
  for (const [i, id] of IDS.entries()) assert.match(lines[i], new RegExp(`^ok {4}${id} +\\S`), lines[i])
  assert.doesNotMatch(r.stdout, /gho_|fakeDoctorToken|fix:/)

  const d = doctor(root, env)
  assert.equal(d.status, 0)
  assert.equal(d.ok, true)
  assert.deepEqual(d.checks.map((c) => c.id), IDS)
  for (const c of d.checks) assert.deepEqual(Object.keys(c), ['id', 'level', 'message', 'fix'])
  assert.ok(d.checks.every((c) => c.level === 'ok' && c.fix === null))

  // Read-only: the working tree is untouched, and gh only read (auth status, the setting, the secret names).
  assert.equal(git(['status', '--porcelain', '--untracked-files=all'], root), '')
  const calls = ghCalls(env)
  assert.ok(calls.length > 0)
  for (const c of calls) {
    assert.ok((c[0] === 'auth' && c[1] === 'status') || c[0] === 'api' || (c[0] === 'secret' && c[1] === 'list'), JSON.stringify(c))
    if (c[0] === 'api') assert.ok(!c.includes('-X') && !c.includes('--method') && !c.some((a) => /^-[fF]$|^--(raw-)?field/.test(a)), JSON.stringify(c))
  }
  assert.ok(calls.some((c) => c.join(' ') === 'api repos/acme/app/actions/permissions/workflow'))
  assert.ok(calls.some((c) => c.join(' ') === 'secret list --app actions --repo acme/app'))

  const quiet = cli(['doctor', '--quiet'], { cwd: root, env })
  assert.deepEqual([quiet.status, quiet.stdout, quiet.stderr], [0, '', ''])
})

test('node: 18 or later runs it, and the hooks get a node (and npx) from PATH', () => {
  assert.equal(nodeCheck([], '16.20.0').level, 'fail')
  assert.match(nodeCheck([], '16.20.0').fix, /Node\.js 18 or later/)
  assert.deepEqual(nodeCheck([], '18.0.0'), { id: 'node', level: 'ok', message: 'Node.js 18.0.0', fix: null })

  const npxHook = [hookCommand(VER, 'session-start')]
  const localHook = [hookCommand(VER, 'session-start', true)]
  const path = process.env.PATH
  try {
    process.env.PATH = NO_GH
    const none = nodeCheck(npxHook)
    assert.equal(none.level, 'warn')
    assert.match(none.message, /no node on PATH/)

    process.env.PATH = pathWith('node-no-npx-bin', ['which', 'node'])
    const noNpx = nodeCheck(npxHook)
    assert.equal(noNpx.level, 'fail')
    assert.match(noNpx.message, /npx is not on PATH/)
    assert.equal(nodeCheck(localHook).level, 'ok') // the local-first command does not need npx

    const old = join(base, 'old-node-bin')
    mkdirSync(old)
    writeFileSync(join(old, 'node'), '#!/bin/sh\necho v16.20.0\n', { mode: 0o755 })
    process.env.PATH = `${old}:${NO_GH}`
    const stale = nodeCheck(npxHook)
    assert.equal(stale.level, 'fail')
    assert.match(stale.message, /the node on PATH is 16\.20\.0/)
  } finally {
    process.env.PATH = path
  }
})

test('config: not set up, broken or odd config; outside a repository exits 2', () => {
  const plain = join(base, 'plain-repo')
  mkdirSync(plain)
  git(['init', '-q', '-b', 'main'], plain)
  let d = doctor(plain)
  assert.equal(d.status, 1)
  assert.deepEqual(d.checks.map((c) => c.id), ['node', 'repo', 'config']) // nothing else applies before init
  assert.equal(d.check('config').level, 'fail')
  assert.match(d.check('config').fix, new RegExp(`npx ${PACKAGE.replace('/', '\\/')} init`))

  mkdirSync(join(plain, '.agentlore'))
  writeFileSync(join(plain, '.agentlore', 'config.json'), '{ not json')
  d = doctor(plain)
  assert.equal(d.status, 1)
  assert.match(d.check('config').message, /not a valid JSON object, so the hooks do nothing/)

  const { root, env } = healthy({ config: { targets: ['claude', 'emacs'] } })
  d = doctor(root, env)
  assert.equal(d.status, 0)
  assert.equal(d.check('config').level, 'warn')
  assert.match(d.check('config').message, /unknown target "emacs" \(ignored\)/)

  // A "targets" that is not a list used to stop every command before it ran; now doctor names it.
  const bad = healthy({ config: { targets: 'claude' } })
  d = doctor(bad.root, bad.env)
  assert.equal(d.status, 1)
  assert.equal(d.check('config').level, 'fail')
  assert.match(d.check('config').message, /"targets" is not a list; no valid target, so no agent gets the team rules/)
  assert.deepEqual(d.checks.map((c) => c.id), IDS) // the other checks still run

  const outside = join(base, 'not-a-repo')
  mkdirSync(outside)
  const r = cli(['doctor'], { cwd: outside })
  assert.equal(r.status, 2)
  assert.match(r.stderr, /not inside a git repository/)
})

test('base: .agentlore/ on origin/<base>, not there yet, never fetched, no origin', () => {
  const { root, env } = healthy()
  assert.equal(doctor(root, env).check('base').level, 'ok')

  // origin/main as of the last fetch has no .agentlore/ (the setup PR has not merged).
  const empty = git(['hash-object', '-t', 'tree', '/dev/null'], root)
  git(['update-ref', 'refs/remotes/origin/main', git(['commit-tree', empty, '-m', 'before agentlore'], root)], root)
  let c = doctor(root, env).check('base')
  assert.equal(c.level, 'warn')
  assert.match(c.message, /^\.agentlore\/ is not on origin\/main \(as of the last fetch\)/)
  assert.match(c.fix, /merge the pull request that adds \.agentlore\/ into main, then git fetch origin main/)

  git(['update-ref', '-d', 'refs/remotes/origin/main'], root)
  c = doctor(root, env).check('base')
  assert.equal(c.level, 'warn')
  assert.match(c.message, /origin\/main was never fetched here/)
  assert.equal(c.fix, 'git fetch origin main')

  const lone = makeRepo(base, { remote: false })
  c = doctor(lone.root, lone.env).check('base')
  assert.equal(c.level, 'warn')
  assert.match(c.message, /no origin remote/)
})

test('hooks: missing, half there, only in the local settings, turned off, not committed, broken', () => {
  const { root, env } = makeRepo(base)
  let d = doctor(root, { ...env, FAKE_GH_ACTIONS_PR: 'on' })
  assert.equal(d.status, 1)
  assert.equal(d.check('hooks').level, 'fail')
  assert.match(d.check('hooks').message, /the SessionStart and SessionEnd hooks are missing from \.claude\/settings\.json/)
  assert.equal(d.check('hook-run'), undefined) // nothing to run
  assert.equal(d.check('hook-version'), undefined)

  mkdirSync(join(root, '.claude'))
  const settings = JSON.parse(/** @type {string} */ (installHooks(null, VER)))
  writeFileSync(join(root, '.claude', 'settings.json'), JSON.stringify({ hooks: { SessionStart: settings.hooks.SessionStart } }))
  d = doctor(root, env)
  assert.equal(d.check('hooks').level, 'fail')
  assert.match(d.check('hooks').message, /the SessionEnd hook is missing .* nothing is captured or proposed after your sessions/)

  rmSync(join(root, '.claude', 'settings.json'))
  writeFileSync(join(root, '.claude', 'settings.local.json'), JSON.stringify(settings))
  d = doctor(root, env)
  assert.equal(d.check('hooks').level, 'warn')
  assert.match(d.check('hooks').message, /only in \.claude\/settings\.local\.json, so teammates don't get them/)
  assert.equal(d.check('hook-run').level, 'ok') // they still run for this developer
  rmSync(join(root, '.claude', 'settings.local.json'))

  writeFileSync(join(root, '.claude', 'settings.json'), JSON.stringify(settings))
  let c = doctor(root, env).check('hooks')
  assert.equal(c.level, 'warn')
  assert.match(c.message, /it is not committed, so teammates don't get them/)
  commitAll(root, 'hooks')
  assert.equal(doctor(root, env).check('hooks').level, 'ok')

  const user = join(/** @type {string} */ (process.env.CLAUDE_CONFIG_DIR), 'settings.json')
  mkdirSync(/** @type {string} */ (process.env.CLAUDE_CONFIG_DIR), { recursive: true })
  writeFileSync(user, JSON.stringify({ disableAllHooks: true }))
  try {
    d = doctor(root, env)
    assert.equal(d.status, 1)
    assert.equal(d.check('hooks').level, 'fail')
    assert.match(d.check('hooks').message, /"disableAllHooks": true in ~\/\.claude\/settings\.json/)
  } finally {
    rmSync(user)
  }

  writeFileSync(join(root, '.claude', 'settings.json'), '{ "hooks": ')
  c = doctor(root, env).check('hooks')
  assert.equal(c.level, 'fail')
  assert.match(c.message, /settings\.json is not valid JSON/)
})

test('hook-run: runs the SessionStart hook without using up the PR notice or touching git hooks', () => {
  const { root, env } = healthy({ config: { hooks: { gitPostCommit: true } } })
  // A background run opened a PR: the next real session start shows a one-time notice.
  logRun(root, { event: 'session-end', captured: 1, promoted: 1, promote: 'created', error: null })
  saveState(root, /** @type {any} */ ({ ...loadState(root), openPr: 'https://github.com/acme/app/pull/7' }))
  const notice = join(stateDir(root), 'notice.json')
  const postCommit = join(root, '.git', 'hooks', 'post-commit')

  const c = doctor(root, env).check('hook-run')
  assert.equal(c.level, 'ok')
  assert.match(c.message, /^hook session-start ran in \d+ ms and printed valid JSON$/)
  assert.equal(existsSync(notice), false)
  assert.equal(existsSync(postCommit), false)

  // The real hook still has the notice to show, and installs the post-commit hook.
  const real = cli(['hook', 'session-start'], { cwd: root, env, input: JSON.stringify({ cwd: root, source: 'startup' }) })
  assert.match(JSON.parse(real.stdout).systemMessage, /opened draft PR #7/)
  assert.equal(existsSync(notice), true)
  assert.equal(existsSync(postCommit), true)

  // Generated files behind .agentlore/: the hook hands the session the team block.
  writeFileSync(join(root, '.agentlore', 'rules', 'use-pnpm.md'), '---\nid: use-pnpm\ntitle: Use pnpm, not yarn\nstatus: approved\nscope: ["**"]\ncreated: 2026-11-01\nupdated: 2026-11-01\nseen: 1\n---\nUse pnpm.\n')
  assert.match(doctor(root, env).check('hook-run').message, /printed valid JSON with the team context/)

  // What the result of a run means.
  const ran = { code: 0, stdout: '', stderr: '', timedOut: false, ms: 80 }
  assert.equal(judgeHookRun(ran).level, 'ok')
  assert.equal(judgeHookRun({ ...ran, stdout: '{"systemMessage":"x"}\n' }).level, 'ok')
  assert.equal(judgeHookRun({ ...ran, code: 1 }).level, 'fail')
  assert.equal(judgeHookRun({ ...ran, stdout: 'Error: boom' }).level, 'fail')
  assert.equal(judgeHookRun({ ...ran, stdout: '[1]' }).level, 'fail')
  assert.match(judgeHookRun({ ...ran, code: 127, timedOut: true, ms: TIMEOUT_MS }).message, /did not answer within 5 s/)
  assert.equal(judgeHookRun({ ...ran, ms: SLOW_HOOK_MS + 1 }).level, 'warn')
})

test('hook-version: the pinned version against the running one', () => {
  const { root, env } = healthy()
  writeFileSync(join(root, '.claude', 'settings.json'), /** @type {string} */ (installHooks(null, '0.0.9')))
  commitAll(root, 'old pin')
  const d = doctor(root, env)
  assert.equal(d.status, 0)
  assert.equal(d.check('hook-version').level, 'warn')
  assert.equal(d.check('hook-version').message, `the hooks pin 0.0.9; this agentlore is ${VER}`)
  assert.equal(d.check('hook-version').fix, `run npx ${PACKAGE}@${VER} init and commit .claude/settings.json`)

  assert.equal(versionCheck([hookCommand(VER, 'session-start'), hookCommand(VER, 'session-end', true)]).level, 'ok')
  const ahead = versionCheck([hookCommand('99.0.0', 'session-start')])
  assert.equal(ahead.level, 'warn')
  assert.match(ahead.message, /newer than this agentlore/)
  assert.equal(ahead.fix, `check with the pinned version: npx ${PACKAGE}@99.0.0 doctor`)
  const unscoped = versionCheck(['npx -y agentlore@0.0.5 hook session-start 2>/dev/null || true'])
  assert.equal(unscoped.level, 'warn')
  assert.match(unscoped.message, /agentlore@0\.0\.5, a different npm package name/)
  assert.equal(versionCheck(['node ./tools/agentlore.js hook session-start']).message, 'the hook commands pin no version')
})

test('local-bin: node_modules/.bin/agentlore when package.json lists the package', () => {
  const { root, env } = healthy({ local: true })
  assert.equal(doctor(root, env).check('local-bin').level, 'warn') // local-first hooks, but no package.json entry
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'app', devDependencies: { [PACKAGE]: `^${VER}` } }))
  let c = doctor(root, env).check('local-bin')
  assert.equal(c.level, 'warn')
  assert.match(c.message, /node_modules\/\.bin\/agentlore is missing, so the hooks fall back to npx/)
  assert.match(c.fix, /npm install/)

  const pkgDir = join(root, 'node_modules', ...PACKAGE.split('/'))
  mkdirSync(pkgDir, { recursive: true })
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: PACKAGE, version: VER }))
  mkdirSync(join(root, 'node_modules', '.bin'))
  writeFileSync(join(root, 'node_modules', '.bin', 'agentlore'), '#!/bin/sh\n', { mode: 0o755 })
  c = doctor(root, env).check('local-bin')
  assert.equal(c.level, 'ok')
  assert.equal(c.message, `node_modules/.bin/agentlore (${VER}) is installed; the hooks run it first`)

  writeFileSync(join(root, '.claude', 'settings.json'), /** @type {string} */ (installHooks(null, VER)))
  c = doctor(root, env).check('local-bin')
  assert.equal(c.level, 'warn')
  assert.match(c.message, /the hooks run npx/)

  const plain = healthy()
  assert.equal(doctor(plain.root, plain.env).check('local-bin'), undefined) // no local install anywhere: no line
})

test('gh: missing, logged out or offline; a fail only while auto-promote would need it', () => {
  const { root, env } = healthy()
  let d = doctor(root, { ...env, PATH: NO_GH })
  assert.equal(d.status, 1)
  assert.equal(d.check('gh').level, 'fail')
  assert.match(d.check('gh').message, /gh \(the GitHub CLI\) is not on PATH/)
  assert.equal(d.check('actions-pr').level, 'warn') // cannot ask GitHub without gh
  assert.match(d.check('actions-pr').message, /^unknown whether GitHub lets Actions open pull requests in acme\/app/)

  d = doctor(root, { ...env, FAKE_GH_AUTH: 'none' })
  assert.equal(d.status, 1)
  assert.equal(d.check('gh').level, 'fail')
  assert.equal(d.check('gh').fix, 'gh auth login')

  d = doctor(root, { ...env, FAKE_GH_AUTH: 'offline' })
  assert.equal(d.status, 0)
  assert.equal(d.check('gh').level, 'warn')
  assert.match(d.check('gh').message, /could not reach github\.com/)

  assert.equal(cli(['pause'], { cwd: root, env }).status, 0)
  d = doctor(root, { ...env, PATH: NO_GH })
  assert.equal(d.check('gh').level, 'warn') // paused: nothing needs gh right now
})

test('workflow: the compile job present, missing, removed, or not on the base branch; other hosts need none', () => {
  const { root, env } = healthy()
  const file = join(root, '.github', 'workflows', 'agentlore.yml')
  writeFileSync(file, workflowText(VER).replace('compile --pr', 'compile --check'))
  commitAll(root, 'no compile job')
  git(['push', '-q', 'origin', 'main'], root)
  let d = doctor(root, env)
  assert.equal(d.check('workflow').level, 'warn')
  assert.match(d.check('workflow').message, /has no compile job/)
  assert.equal(d.check('actions-pr'), undefined) // no compile job, no pull request to open

  rmSync(file)
  commitAll(root, 'no workflow')
  git(['push', '-q', 'origin', 'main'], root)
  d = doctor(root, env)
  assert.equal(d.check('workflow').level, 'warn')
  assert.match(d.check('workflow').message, /^no \.github\/workflows\/agentlore\.yml, so nothing regenerates CLAUDE\.md/)

  writeFileSync(file, workflowText(VER))
  commitAll(root, 'workflow back, not pushed')
  d = doctor(root, env)
  assert.equal(d.check('workflow').level, 'warn')
  assert.match(d.check('workflow').message, /is not on origin\/main \(as of the last fetch\)/)

  const other = makeRepo(base, { remote: false })
  git(['remote', 'add', 'origin', 'https://gitlab.com/acme/app.git'], other.root)
  d = doctor(other.root, other.env)
  assert.equal(d.check('workflow').level, 'ok')
  assert.match(d.check('workflow').message, /origin is not on GitHub/)
  assert.equal(d.check('gh').level, 'ok')
  assert.match(d.check('gh').message, /^not needed/)
  assert.equal(d.check('actions-pr'), undefined)
  assert.equal(ghCalls(other.env).length, 0)
})

test('actions-pr: the GitHub setting or an AGENTLORE_TOKEN secret; unknown without admin rights; names only', () => {
  const { root, env } = healthy()
  const off = { ...env, FAKE_GH_ACTIONS_PR: 'off' }

  let d = doctor(root, off)
  assert.equal(d.status, 1)
  assert.equal(d.ok, false)
  const c = d.check('actions-pr')
  assert.equal(c.level, 'fail')
  assert.match(c.message, /GitHub does not let Actions open pull requests in acme\/app, and there is no AGENTLORE_TOKEN secret, so the compile job fails/)
  assert.match(c.fix, /"Allow GitHub Actions to create and approve pull requests" under Workflow permissions at https:\/\/github\.com\/acme\/app\/settings\/actions/)
  assert.match(c.fix, /or add a repository secret AGENTLORE_TOKEN/)
  const human = cli(['doctor'], { cwd: root, env: off })
  assert.equal(human.status, 1)
  assert.match(human.stdout, /^fail  actions-pr {4}GitHub does not let Actions .*; fix: turn on "Allow GitHub Actions/m)

  d = doctor(root, { ...off, FAKE_GH_SECRETS: 'NPM_TOKEN,AGENTLORE_TOKEN' })
  assert.equal(d.status, 0)
  assert.equal(d.check('actions-pr').message, 'the compile job can open pull requests in acme/app: an AGENTLORE_TOKEN repository secret is set')
  d = doctor(root, { ...off, FAKE_GH_ORG_SECRETS: 'AGENTLORE_TOKEN' })
  assert.equal(d.status, 0)
  assert.match(d.check('actions-pr').message, /an AGENTLORE_TOKEN organization secret is set/)

  // Without admin rights the setting cannot be read: unknown, with the manual check, never a fail.
  d = doctor(root, { ...env, FAKE_GH_ACTIONS_PR: 'forbidden' })
  assert.equal(d.status, 0)
  assert.equal(d.check('actions-pr').level, 'warn')
  assert.match(d.check('actions-pr').message, /^unknown whether .*needs admin rights, and there is no AGENTLORE_TOKEN secret$/)
  assert.match(d.check('actions-pr').fix, /^check by hand: https:\/\/github\.com\/acme\/app\/settings\/actions/)
  d = doctor(root, { ...env, FAKE_GH_ACTIONS_PR: 'forbidden', FAKE_GH_SECRETS: 'forbidden' })
  assert.equal(d.check('actions-pr').level, 'warn')
  assert.doesNotMatch(d.check('actions-pr').message, /there is no/)
  d = doctor(root, { ...off, FAKE_GH_SECRETS: 'forbidden' })
  assert.equal(d.check('actions-pr').level, 'warn') // setting off, but a secret may exist
  assert.match(d.check('actions-pr').fix, /nothing to do if AGENTLORE_TOKEN exists/)

  // Secrets are listed by name; nothing that could print or change a value is called.
  for (const call of ghCalls(env)) assert.ok(!(call[0] === 'secret' && call[1] !== 'list'), JSON.stringify(call))

  assert.deepEqual(githubRepo('git@github.example.com:acme/app.git'), { host: 'github.example.com', owner: 'acme', repo: 'app' })
  assert.deepEqual(githubRepo('ssh://git@github.com:22/acme/app'), { host: 'github.com', owner: 'acme', repo: 'app' })
  assert.deepEqual(githubRepo('https://x-access-token:abc@github.com/acme/app.git'), { host: 'github.com', owner: 'acme', repo: 'app' })
  assert.equal(githubRepo('/srv/git/app.git'), null)
})

test('paused: agentlore pause, AGENTLORE_AUTO=0, and promote.auto: false', () => {
  const { root, env } = healthy()
  assert.equal(doctor(root, env).check('paused').message, 'not paused; auto-promote is on')
  assert.equal(cli(['pause'], { cwd: root, env }).status, 0)
  let c = doctor(root, env).check('paused')
  assert.equal(c.level, 'warn')
  assert.match(c.message, /^paused for you here since \d{4}-\d\d-\d\d \d\d:\d\d UTC/)
  assert.equal(c.fix, `run npx ${PACKAGE} resume`)
  assert.equal(cli(['resume'], { cwd: root, env }).status, 0)

  c = doctor(root, { ...env, AGENTLORE_AUTO: '0' }).check('paused')
  assert.equal(c.level, 'warn')
  assert.equal(c.fix, 'unset AGENTLORE_AUTO')

  const team = healthy({ config: { promote: { auto: false } } })
  c = doctor(team.root, team.env).check('paused')
  assert.equal(c.level, 'warn')
  assert.match(c.message, /auto-promote is off for the team/)
})

test('privacy: transcripts and user-level files need the team config and your own opt-in', () => {
  const { root, env } = healthy()
  assert.equal(doctor(root, env).check('privacy').message, 'transcripts off; user-level files off')
  assert.equal(doctor(root, { ...env, AGENTLORE_TRANSCRIPTS: '1' }).check('privacy').message,
    'transcripts off (you opted in, but the team config has capture.transcripts off); user-level files off')

  const team = healthy({ config: { capture: { transcripts: true, includeUserLevel: true } } })
  assert.equal(doctor(team.root, team.env).check('privacy').message,
    'transcripts off (the team allows it; you have not opted in with AGENTLORE_TRANSCRIPTS=1); user-level files off (the team allows it; you have not opted in with AGENTLORE_INCLUDE_USER_LEVEL=1)')
  const noClaude = { ...team.env, AGENTLORE_TRANSCRIPTS: '1', AGENTLORE_INCLUDE_USER_LEVEL: '1', PATH: NO_GH }
  const c = doctor(team.root, noClaude).check('privacy')
  assert.equal(c.level, 'warn')
  assert.match(c.message, /^transcripts on; user-level files on; but the claude CLI is not on PATH/)
})

test('last-run: none yet, a good run, a failed run, a failed automatic promote', () => {
  const { root, env } = healthy()
  assert.equal(doctor(root, env).check('last-run').message, 'no background run yet; one starts when a Claude Code session ends')

  logRun(root, { event: 'session-end', captured: 2, promoted: 1, promote: 'created', error: null })
  let c = doctor(root, env).check('last-run')
  assert.equal(c.level, 'ok')
  assert.match(c.message, /^last background run \(\d{4}-\d\d-\d\d \d\d:\d\d UTC, session-end\): captured 2, promoted 1$/)

  logRun(root, { event: 'session-end', captured: 0, promoted: 0, error: 'capture: EACCES reading /home/alice/.claude/x' })
  c = doctor(root, env).check('last-run')
  assert.equal(c.level, 'warn')
  assert.match(c.message, /failed: capture: EACCES reading ~\/.claude\/x|failed: capture: EACCES/)
  assert.equal(c.fix, `run npx ${PACKAGE} capture to see the whole error`)

  logRun(root, { event: 'session-end', captured: 0, promoted: 0, error: null, skipped: 'locked' })
  assert.match(doctor(root, env).check('last-run').message, /skipped: another run was in progress$/)

  saveState(root, /** @type {any} */ ({ ...loadState(root), promoteError: { ts: '2026-12-03T08:03:00.000Z', message: 'git push failed: remote rejected' } }))
  c = doctor(root, env).check('last-run')
  assert.equal(c.level, 'warn')
  assert.equal(c.message, 'the last automatic promote failed (2026-12-03 08:03 UTC): git push failed: remote rejected')
  assert.equal(c.fix, `run npx ${PACKAGE} promote to retry now and see the whole error`)
})

test('doctor takes only the global flags, and --help lists it', () => {
  const { root, env } = healthy()
  const bad = cli(['doctor', '--fix'], { cwd: root, env })
  assert.equal(bad.status, 2)
  assert.match(bad.stderr, /^agentlore doctor: unknown flag --fix/)
  assert.equal(cli(['doctor', 'now'], { cwd: root, env }).status, 2)
  assert.match(cli(['--help'], { cwd: root, env }).stdout, /^ {2}doctor {15}check the setup/m)
  assert.match(cli(['doctor', '--help'], { cwd: root, env }).stdout, /^Usage: agentlore doctor \[--json\]/)
  assert.equal(ghCalls(env).length, 0) // --help and usage errors run nothing
})
