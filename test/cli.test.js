// The command line itself: --help never runs a command, and unknown flags or arguments fail with the usage.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { COMMANDS, PACKAGE, SPECS, parseArgs, usageError, version } from '../src/cli.js'
import { addCandidate, listCandidates, loadState } from '../src/inbox.js'
import { stateDir } from '../src/paths.js'
import { candidate, cli, ghCalls, git, isolate, makeRepo, remoteBranches } from './loop-helpers.js'

const { base } = isolate('cli')
process.env.CODEX_HOME = join(base, 'home', '.codex')

/** Everything a command could change: the checkout, the origin, gh, and the local state. @param {string} root @param {string} bare @param {any} env */
function world(root, bare, env) {
  const dir = stateDir(root)
  return {
    head: git(['rev-parse', 'HEAD'], root),
    status: git(['status', '--porcelain', '--untracked-files=all'], root),
    branches: git(['branch', '--list'], root),
    remote: remoteBranches(bare),
    gh: ghCalls(env),
    state: loadState(root),
    inbox: listCandidates(root).length,
    stateFiles: readdirSync(dir).sort(),
  }
}

test('<command> --help and -h print that command\'s usage and run nothing', () => {
  const { root, bare, env } = makeRepo(base)
  addCandidate(root, candidate('Run the linter before committing', 'Run pnpm lint before every commit.'))
  const before = world(root, bare, env)
  for (const command of COMMANDS) {
    for (const flag of ['--help', '-h']) {
      const r = cli([command, flag], { cwd: root, env })
      assert.equal(r.status, 0, `${command} ${flag}: ${r.stderr}`)
      assert.ok(r.stdout.startsWith(`Usage: agentlore ${command}`), `${command} ${flag} printed:\n${r.stdout}`)
      assert.equal(r.stderr, '')
    }
  }
  // --help wins over everything else on the line, also a typo or a flag that would write.
  for (const args of [['promote', '--dryrun', '--help'], ['promote', 'now', '-h'], ['pause', '--json', '--help'], ['uninstall', '--purge', '--help'],
    ['prune', '--write', '--in-place', '-h'], ['capture', '--source', '-h'], ['init', '--targets', 'cursor', '--help']]) {
    const r = cli(args, { cwd: root, env })
    assert.equal(r.status, 0, args.join(' '))
    assert.ok(r.stdout.startsWith(`Usage: agentlore ${args[0]}`), args.join(' '))
  }
  assert.deepEqual(world(root, bare, env), before)
  assert.equal(before.gh.length, 0)
  assert.equal(before.state.paused, undefined)
})

test('help works outside a repository, and `help <command>` prints the command\'s usage', () => {
  const dir = join(base, 'not-a-repo')
  mkdirSync(dir, { recursive: true })
  for (const command of ['status', 'prune', 'promote', 'init']) {
    const r = cli([command, '--help'], { cwd: dir })
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, new RegExp(`^Usage: agentlore ${command}`))
  }
  assert.match(cli(['help', 'status'], { cwd: dir }).stdout, /^Usage: agentlore status \[--json\]/)
  assert.match(cli(['help'], { cwd: dir }).stdout, /Run agentlore <command> --help/)
  assert.match(cli(['--help'], { cwd: dir }).stdout, /^agentlore: team memory/)
  assert.equal(cli(['--help'], { cwd: dir }).status, 0)
  assert.equal(cli([], { cwd: dir }).status, 2)
  // Usage lists every flag the command takes.
  for (const [command, spec] of Object.entries(SPECS)) {
    for (const flag of spec.flags || []) assert.match(spec.usage, new RegExp(`--${flag}\\b`), `${command} usage misses --${flag}`)
  }
})

test('unknown flags and arguments exit 2 with the usage, before anything runs', () => {
  const { root, bare, env } = makeRepo(base)
  addCandidate(root, candidate('Run the linter before committing', 'Run pnpm lint before every commit.'))
  const before = world(root, bare, env)
  const cases = [
    [['promote', '--dryrun'], /unknown flag --dryrun/],
    [['promote', 'dry-run'], /unknown argument "dry-run"/],
    [['promote', '-n'], /unknown argument "-n"/],
    [['promote', '--', '--dry-run'], /unknown argument "--dry-run"/],
    [['status', '--bogus'], /unknown flag --bogus/],
    [['status', 'now'], /unknown argument "now"/],
    [['lint', '--bogus'], /unknown flag --bogus/],
    [['lint', '--stric'], /unknown flag --stric/],
    [['pause', '--bogus'], /unknown flag --bogus/],
    [['resume', '--all'], /unknown flag --all/],
    [['capture', '--sorce', 'codex'], /unknown flag --sorce/],
    [['capture', '--source'], /--source needs a value/],
    [['capture', '--source='], /--source needs a value/],
    [['drift', '--fix'], /unknown flag --fix/],
    [['prune', '--wirte'], /unknown flag --wirte/],
    [['uninstall', '--dryrun'], /unknown flag --dryrun/],
    [['compile', '--chekc'], /unknown flag --chekc/],
    [['init', '--no-hook'], /unknown flag --no-hook/],
    [['status', '--cwd'], /--cwd needs a value/],
  ]
  for (const [args, message] of cases) {
    const r = cli(/** @type {string[]} */ (args), { cwd: root, env })
    assert.equal(r.status, 2, `${args.join(' ')}: ${r.stdout}${r.stderr}`)
    assert.match(r.stderr, new RegExp(`^agentlore ${args[0]}: `), args.join(' '))
    assert.match(r.stderr, /** @type {RegExp} */ (message), args.join(' '))
    assert.match(r.stderr, new RegExp(`Usage: agentlore ${args[0]}`), args.join(' '))
    assert.equal(r.stdout, '', args.join(' '))
  }
  assert.deepEqual(world(root, bare, env), before) // the typo'd promote pushed nothing, pause paused nothing
  const j = cli(['status', '--bogus', '--json'], { cwd: root, env })
  assert.equal(j.status, 2)
  assert.deepEqual(JSON.parse(j.stdout), { error: 'unknown flag --bogus' })
  const q = cli(['promote', '--dryrun', '--quiet'], { cwd: root, env })
  assert.deepEqual([q.status, q.stdout, q.stderr], [2, '', ''])
})

test('every flag the commands, CI and docs use is still accepted', () => {
  const ok = [
    'init --targets claude,agents --import --no-hooks --no-ci --json', 'init --targets=claude --ci', 'init --targets claude',
    'compile --check --json --quiet', 'capture --source claude-memory --json', 'capture --auto --transcript /tmp/t.jsonl --cwd /x',
    'promote --dry-run --json', 'promote --auto', 'drift --json', 'lint --strict --json', 'prune --write --in-place',
    'prune --pr', 'prune --write', 'prune --issue --json', 'status --json --cwd /x', 'pause --json', 'resume --quiet',
    'uninstall --dry-run --purge --json', 'hook session-start', 'hook session-end --anything', 'background --event session-end --cwd /x --transcript /t',
  ]
  for (const line of ok) {
    const { flags, positional } = parseArgs(line.split(' '))
    assert.equal(usageError(positional[0], flags, positional.slice(1)), '', line)
  }
})

test('valid flags still reach the command', () => {
  const { root, bare, env } = makeRepo(base)
  addCandidate(root, candidate('Run the linter before committing', 'Run pnpm lint before every commit.'))
  const dry = cli(['promote', '--dry-run', '--json'], { cwd: root, env })
  assert.equal(dry.status, 0, dry.stderr)
  assert.equal(JSON.parse(dry.stdout).status, 'dry-run')
  assert.deepEqual(remoteBranches(bare), ['main'])
  assert.equal(cli(['compile', '--check', '--quiet'], { cwd: root, env }).status, 0)
  const strict = cli(['lint', '--strict', '--json'], { cwd: root, env })
  assert.equal(JSON.parse(strict.stdout).strict, true)
  assert.equal(JSON.parse(cli(['uninstall', '--dry-run', '--json'], { cwd: root, env }).stdout).dryRun, true)
  assert.ok(existsSync(join(root, 'CLAUDE.md')))
  // The internal hook commands never fail over a flag: a hook must not break the session.
  const plain = join(base, 'plain-dir')
  mkdirSync(plain, { recursive: true })
  const hook = cli(['hook', 'session-start', '--bogus'], { cwd: plain, env })
  assert.deepEqual([hook.status, hook.stderr], [0, ''])
})

test('the npm package is the scoped @samthebuilder/agentlore, published public, and installs the agentlore command', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.name, '@samthebuilder/agentlore')
  assert.equal(PACKAGE, pkg.name)
  assert.equal(version(), pkg.version)
  assert.deepEqual(pkg.publishConfig, { access: 'public' })
  assert.deepEqual(pkg.bin, { agentlore: 'bin/agentlore.js' })
})
