import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { BEGIN } from '../src/compile.js'
import { version } from '../src/cli.js'
import { parse } from '../src/frontmatter.js'
import { bulletLines, splitSentence } from '../src/commands/init.js'
import { cleanup, cli, git, plainDir, read, readJsonFile, repo, snapshot, writeFiles } from './helpers.js'

after(cleanup)

const V = version()
const ours = (/** @type {string} */ sub) => ({ hooks: [{ type: 'command', command: `npx -y agentlore@${V} hook ${sub} 2>/dev/null || true`, timeout: 15 }] })

test('init sets up a fresh repo and prints at most 4 lines', () => {
  const root = repo()
  const r = cli(root, 'init')
  assert.equal(r.code, 0, r.stderr)
  assert.ok(r.lines.length <= 4, r.stdout)
  assert.match(r.lines[0], /^agentlore: set up for claude, agents$/)
  assert.match(r.stdout, /commit .* push; everything else is automatic/)
  assert.equal(r.stderr, '')

  assert.deepEqual(readJsonFile(root, '.agentlore/config.json'), { version: 1, targets: ['claude', 'agents'] })
  assert.ok(existsSync(join(root, '.agentlore', 'rules')))
  assert.ok(existsSync(join(root, '.agentlore', 'decisions')))
  assert.match(read(root, '.agentlore/README.md'), /pull request/)
  assert.deepEqual(readJsonFile(root, '.claude/settings.json'), { hooks: { SessionStart: [ours('session-start')], SessionEnd: [ours('session-end')] } })

  const wf = read(root, '.github/workflows/agentlore.yml')
  assert.doesNotMatch(wf, /\{\{version\}\}/)
  assert.ok(wf.includes(`npx -y agentlore@${V} lint`))
  assert.ok(wf.includes(`npx -y agentlore@${V} compile --check`))
  assert.ok(wf.includes(`npx -y agentlore@${V} prune --issue`))
  assert.match(wf, /GH_TOKEN: \$\{\{ github\.token \}\}/)
  assert.match(wf, /issues: write/)
  assert.match(wf, /uses: actions\/checkout@[0-9a-f]{40} # v\d/)
  assert.match(wf, /uses: actions\/setup-node@[0-9a-f]{40} # v\d/)
  assert.match(wf, /schedule:/)
  assert.match(wf, /workflow_dispatch:/)

  assert.ok(read(root, 'CLAUDE.md').includes(BEGIN))
  assert.ok(read(root, 'AGENTS.md').includes(BEGIN))
})

test('init twice is idempotent', () => {
  const root = repo({ 'CLAUDE.md': '# Project\n\n- Use pnpm, not npm. The lockfile is pnpm-lock.yaml.\n' })
  assert.equal(cli(root, 'init', '--import').code, 0)
  const first = snapshot(root)
  const again = cli(root, 'init', '--import')
  assert.equal(again.code, 0, again.stderr)
  assert.deepEqual(again.lines, ['agentlore: already set up for claude; nothing to change'])
  assert.deepEqual(snapshot(root), first)
})

test('init keeps existing settings keys, other hooks and indentation', () => {
  const settings = {
    permissions: { allow: ['Bash(npm test)'] },
    env: { FOO: '1' },
    hooks: {
      SessionStart: [{ matcher: 'startup', hooks: [{ type: 'command', command: 'echo hi' }] }],
      PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: './guard.sh', timeout: 5 }] }],
    },
  }
  const root = repo({ '.claude/settings.json': JSON.stringify(settings, null, 4) + '\n' })
  assert.equal(cli(root, 'init').code, 0)
  const text = read(root, '.claude/settings.json')
  assert.match(text, /\n {4}"permissions"/)
  const got = JSON.parse(text)
  assert.deepEqual(got.permissions, settings.permissions)
  assert.deepEqual(got.env, settings.env)
  assert.deepEqual(got.hooks.PreToolUse, settings.hooks.PreToolUse)
  assert.deepEqual(got.hooks.SessionStart, [settings.hooks.SessionStart[0], ours('session-start')])
  assert.deepEqual(got.hooks.SessionEnd, [ours('session-end')])
  assert.deepEqual(Object.keys(got), ['permissions', 'env', 'hooks'])

  assert.equal(cli(root, 'init').code, 0)
  assert.equal(read(root, '.claude/settings.json'), text)
})

test('init moves older agentlore pins forward and never back', () => {
  const settings = {
    hooks: {
      SessionStart: [{ matcher: 'startup', hooks: [{ type: 'command', command: 'npx -y agentlore@0.0.1 hook session-start', timeout: 20 }] }],
      SessionEnd: [{ hooks: [{ type: 'command', command: 'npx -y agentlore@99.0.0 hook session-end', timeout: 15 }] }],
    },
  }
  const workflow = 'name: agentlore\n# my edit\njobs:\n  check:\n    steps:\n      - run: npx -y agentlore@0.0.1 lint\n'
  const root = repo({ '.claude/settings.json': JSON.stringify(settings, null, 2) + '\n', '.github/workflows/agentlore.yml': workflow })
  const r = cli(root, 'init')
  assert.equal(r.code, 0, r.stderr)
  const got = readJsonFile(root, '.claude/settings.json')
  // an installed command gets the current shape (silenced npx) and version; a newer agentlore's entry is left alone
  assert.deepEqual(got.hooks.SessionStart, [{ matcher: 'startup', hooks: [{ type: 'command', command: `npx -y agentlore@${V} hook session-start 2>/dev/null || true`, timeout: 20 }] }])
  assert.deepEqual(got.hooks.SessionEnd, settings.hooks.SessionEnd)
  assert.equal(read(root, '.github/workflows/agentlore.yml'), workflow.replace('agentlore@0.0.1', `agentlore@${V}`))
})

test('--no-hooks and --no-ci leave settings and CI alone', () => {
  const root = repo()
  const r = cli(root, 'init', '--no-hooks', '--no-ci')
  assert.equal(r.code, 0, r.stderr)
  assert.equal(existsSync(join(root, '.claude')), false)
  assert.equal(existsSync(join(root, '.github')), false)
  assert.ok(existsSync(join(root, '.agentlore', 'config.json')))
  assert.ok(read(root, 'CLAUDE.md').includes(BEGIN))
  assert.doesNotMatch(r.stdout, /settings\.json|workflows/)
})

test('--import turns top-level bullets into rules and keeps the original lines', () => {
  const claude = [
    '# Project',
    '',
    '- Use pnpm, not npm. The lockfile is pnpm-lock.yaml.',
    '- Run the tests with',
    '  `pnpm test` before pushing.',
    '  - a nested bullet is not a rule',
    '* Never commit .env files!',
    '- [ ] a task, not a rule',
    '- Ask ops@example.com for access.',
    '',
    '```sh',
    '- not a bullet, it is code',
    '```',
    '',
    BEGIN,
    '- Generated lines are skipped.',
    '<!-- agentlore:end -->',
    '',
  ].join('\n')
  const agents = '# Agents\n\n- Use pnpm, not npm. The lockfile is pnpm-lock.yaml.\n- Prefer small pull requests, e.g. under 400 lines.\n'
  const root = repo({ 'CLAUDE.md': claude, 'AGENTS.md': agents })
  const r = cli(root, 'init', '--import')
  assert.equal(r.code, 0, r.stderr)
  assert.ok(r.lines.length <= 4, r.stdout)
  assert.match(r.stdout, /imported 4 rules from CLAUDE\.md, AGENTS\.md \(skipped 1 .*\); the original lines are still there, delete them/)

  const files = readdirSync(join(root, '.agentlore', 'rules')).filter((f) => f.endsWith('.md')).sort()
  assert.deepEqual(files, ['never-commit-env-files.md', 'prefer-small-pull-requests-e-g-under-400-lines.md', 'run-the-tests-with-pnpm-test-before-pushing.md', 'use-pnpm-not-npm.md'])
  const pnpm = parse(read(root, '.agentlore/rules/use-pnpm-not-npm.md'))
  assert.equal(pnpm.data.id, 'use-pnpm-not-npm')
  assert.equal(pnpm.data.title, 'Use pnpm, not npm')
  assert.equal(pnpm.data.status, 'approved')
  assert.equal(pnpm.data.origin, 'import')
  assert.deepEqual(pnpm.data.scope, ['**'])
  assert.equal(pnpm.body, 'The lockfile is pnpm-lock.yaml.\n')
  assert.equal(parse(read(root, '.agentlore/rules/run-the-tests-with-pnpm-test-before-pushing.md')).data.title, 'Run the tests with `pnpm test` before pushing')

  const claudeNow = read(root, 'CLAUDE.md')
  assert.ok(claudeNow.startsWith(claude.slice(0, claude.indexOf(BEGIN))), 'lines outside the block are kept')
  assert.match(claudeNow, /## Rules\n- Never commit \.env files!/)
  assert.doesNotMatch(claudeNow, /Generated lines are skipped/)
  assert.ok(read(root, 'AGENTS.md').startsWith(agents))
})

test('bulletLines and splitSentence', () => {
  assert.deepEqual(bulletLines('- a b\n  c\n+ d\n  - e\n  f\n---\n* * *\n- @docs/x.md\n- [link](http://x)\n~~~\n- g\n~~~\n'), ['a b c', 'd'])
  assert.deepEqual(splitSentence('Use X, e.g. for Y. Then Z.'), { title: 'Use X, e.g. for Y', body: 'Then Z.' })
  assert.deepEqual(splitSentence('No period here'), { title: 'No period here', body: '' })
  assert.deepEqual(splitSentence('See src/a.ts first.'), { title: 'See src/a.ts first', body: '' })
})

test('init outside a git repo exits 2', () => {
  const dir = plainDir()
  const r = cli(dir, 'init')
  assert.equal(r.code, 2)
  assert.match(r.stderr, /not inside a git repository/)
  assert.equal(existsSync(join(dir, '.agentlore')), false)
})

test('a broken settings.json stops init before it writes anything', () => {
  const root = repo({ '.claude/settings.json': '{ "hooks": ' })
  const r = cli(root, 'init')
  assert.equal(r.code, 2)
  assert.match(r.stderr, /settings\.json is not valid JSON.*--no-hooks/)
  assert.equal(existsSync(join(root, '.agentlore')), false)
  assert.equal(read(root, '.claude/settings.json'), '{ "hooks": ')
  assert.equal(cli(root, 'init', '--no-hooks').code, 0)
})

test('--targets sets and later changes the targets', () => {
  const root = repo()
  const r = cli(root, 'init', '--targets', 'claude,cursor', '--no-ci')
  assert.equal(r.code, 0, r.stderr)
  assert.deepEqual(readJsonFile(root, '.agentlore/config.json').targets, ['claude', 'cursor'])
  assert.ok(existsSync(join(root, '.cursor', 'rules', 'agentlore.mdc')))
  assert.equal(existsSync(join(root, 'AGENTS.md')), false)

  const again = cli(root, 'init', '--targets=agents', '--no-ci')
  assert.equal(again.code, 0, again.stderr)
  assert.match(again.lines[0], /^agentlore: updated for agents$/)
  assert.deepEqual(readJsonFile(root, '.agentlore/config.json'), { version: 1, targets: ['agents'] })
  assert.ok(existsSync(join(root, 'AGENTS.md')))

  assert.equal(cli(root, 'init', '--targets', 'claude,bogus').code, 2)
  assert.equal(cli(root, 'init', '--targets').code, 2)
  assert.equal(cli(root, 'init', '--no-hook').code, 2)
})

test('init detects targets and the default branch', () => {
  const root = repo({ 'AGENTS.md': '# Agents\n' }, 'master')
  mkdirSync(join(root, '.cursor'))
  git(root, 'commit', '-q', '--allow-empty', '-m', 'first')
  const r = cli(root, 'init', '--no-ci', '--no-hooks')
  assert.equal(r.code, 0, r.stderr)
  assert.deepEqual(readJsonFile(root, '.agentlore/config.json'), { version: 1, targets: ['agents', 'cursor'], promote: { base: 'master' } })
})

test('init --json emits the result object only', () => {
  const root = repo()
  const r = cli(root, 'init', '--json')
  assert.equal(r.code, 0, r.stderr)
  const out = JSON.parse(r.stdout)
  assert.equal(out.fresh, true)
  assert.equal(out.version, V)
  assert.deepEqual(out.targets, ['claude', 'agents'])
  assert.ok(out.created.includes('.agentlore/config.json'))
  assert.ok(out.created.includes('.claude/settings.json'))
  assert.ok(out.created.includes('.github/workflows/agentlore.yml'))
  assert.ok(out.created.includes('CLAUDE.md'))
  assert.deepEqual(out.compile.written.sort(), ['AGENTS.md', 'CLAUDE.md'])
  const again = JSON.parse(cli(root, 'init', '--json').stdout)
  assert.deepEqual([again.created, again.updated], [[], []])
})

test('init works from a subdirectory and keeps config edits', () => {
  const root = repo()
  mkdirSync(join(root, 'src', 'deep'), { recursive: true })
  assert.equal(cli(join(root, 'src', 'deep'), 'init', '--no-ci').code, 0)
  assert.ok(existsSync(join(root, '.agentlore', 'config.json')))
  writeFiles(root, { '.agentlore/config.json': '{\n    "version": 1,\n    "targets": ["claude", "agents"],\n    "budget": { "maxLines": 50 }\n}\n' })
  const before = read(root, '.agentlore/config.json')
  assert.equal(cli(root, 'init', '--no-ci').code, 0)
  assert.equal(read(root, '.agentlore/config.json'), before)
})
