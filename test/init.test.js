import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BEGIN } from '../src/compile.js'
import { version } from '../src/cli.js'
import { parse } from '../src/frontmatter.js'
import { CI_SETTING_LINE, bulletItems, bulletLines, hasLocalAgentlore, removeBullets, ruleSlug, splitSentence } from '../src/commands/init.js'
import { hookCommand, installHooks, parseInstalled, upgradeCommand } from '../src/settings.js'
import { cleanup, cli, env, git, plainDir, read, readJsonFile, repo, snapshot, writeFiles } from './helpers.js'

after(cleanup)

const V = version()
const BIN = fileURLToPath(new URL('../bin/agentlore.js', import.meta.url))
const posix = { skip: process.platform === 'win32' ? 'POSIX shell and symlinks' : false }
const ours = (/** @type {string} */ sub) => ({ hooks: [{ type: 'command', command: `npx -y @samthebuilder/agentlore@${V} hook ${sub} 2>/dev/null || true`, timeout: 15 }] })

/** The first directory on PATH holding an executable `name` ('' when none). @param {string} name */
const onPath = (name) => (process.env.PATH || '').split(delimiter).map((d) => join(d, name)).find((p) => existsSync(p)) || ''

/** A PATH directory with a fake `gh` (true) or with only git and which in it (false). @param {boolean} gh */
function pathWith(gh) {
  const bin = plainDir()
  if (gh) {
    writeFileSync(join(bin, 'gh'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    return `${bin}${delimiter}${process.env.PATH}`
  }
  for (const name of ['git', 'which']) { const p = onPath(name); if (p) symlinkSync(p, join(bin, name)) }
  return bin
}

/** Runs bin/agentlore.js with extra environment variables (e.g. PATH). @param {string} cwd @param {Record<string, string>} extra @param {...string} args */
function cliEnv(cwd, extra, ...args) {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd, env: { ...env(), ...extra }, encoding: 'utf8' })
  return { code: r.status, stdout: r.stdout, stderr: r.stderr, lines: r.stdout.split('\n').filter(Boolean) }
}

test('init sets up a fresh repo, says that PRs open at session end, and suggests a branch and a PR', posix, () => {
  const root = repo()
  const r = cliEnv(root, { PATH: pathWith(true) }, 'init')
  assert.equal(r.code, 0, r.stderr)
  assert.deepEqual(r.lines, [
    'agentlore: set up for claude, agents',
    'wrote .agentlore/, .claude/settings.json, .github/workflows/agentlore.yml, CLAUDE.md, AGENTS.md',
    'when a Claude Code session ends, agentlore opens or updates a draft pull request with what your agent learned (at most once a day)',
    'preview it: npx @samthebuilder/agentlore promote --dry-run; opt out for yourself: npx @samthebuilder/agentlore pause',
    CI_SETTING_LINE,
    'next: commit these files on a branch and open a pull request into main; once it merges, the rest is automatic',
  ])
  assert.doesNotMatch(r.stdout, /\bpush\b/)
  assert.equal(r.stderr, '')

  assert.deepEqual(readJsonFile(root, '.agentlore/config.json'), { version: 1, targets: ['claude', 'agents'] })
  assert.ok(existsSync(join(root, '.agentlore', 'rules')))
  assert.ok(existsSync(join(root, '.agentlore', 'decisions')))
  // The README says what reviewers do (edit .agentlore/ only) and that the workflow regenerates the files after merges.
  const readme = read(root, '.agentlore/README.md')
  assert.match(readme, /pull request/)
  assert.match(readme, /Reviewers only edit files in \.agentlore\/; nothing needs to be run\./)
  assert.match(readme, /After each merge, the agentlore workflow regenerates CLAUDE\.md, AGENTS\.md/)
  assert.doesNotMatch(readme, /CI\s+checks that it is up to date/)
  assert.deepEqual(readJsonFile(root, '.claude/settings.json'), { hooks: { SessionStart: [ours('session-start')], SessionEnd: [ours('session-end')] } })

  const wf = read(root, '.github/workflows/agentlore.yml')
  assert.doesNotMatch(wf, /\{\{version\}\}/)
  assert.ok(wf.includes(`npx -y @samthebuilder/agentlore@${V} lint`))
  assert.ok(wf.includes(`npx -y @samthebuilder/agentlore@${V} compile --check`))
  assert.ok(wf.includes(`npx -y @samthebuilder/agentlore@${V} prune --issue`))
  assert.match(wf, /GH_TOKEN: \$\{\{ github\.token \}\}/)
  assert.match(wf, /issues: write/)
  assert.match(wf, /uses: actions\/checkout@[0-9a-f]{40} # v\d/)
  assert.match(wf, /uses: actions\/setup-node@[0-9a-f]{40} # v\d/)
  assert.match(wf, /schedule:/)
  assert.match(wf, /workflow_dispatch:/)

  assert.ok(read(root, 'CLAUDE.md').includes(BEGIN))
  assert.ok(read(root, 'AGENTS.md').includes(BEGIN))

  // a later run that changes something prints no PR lines again, and names the configured base branch
  writeFiles(root, { '.agentlore/config.json': JSON.stringify({ version: 1, targets: ['claude'], promote: { base: 'trunk' } }) })
  const again = cliEnv(root, { PATH: pathWith(true) }, 'init', '--targets', 'claude,agents')
  assert.equal(again.code, 0, again.stderr)
  assert.doesNotMatch(again.stdout, /session ends|promote --dry-run/)
  assert.match(again.lines.at(-1), /^next: commit these files on a branch and open a pull request into trunk; once it merges/)
})

test('init names the GitHub setting the compile job needs only when it adds the workflow', posix, () => {
  const ci = (/** @type {{ lines: string[] }} */ r) => r.lines.filter((l) => l === CI_SETTING_LINE).length
  assert.match(CI_SETTING_LINE, /"Allow GitHub Actions to create and approve pull requests"/)
  assert.match(CI_SETTING_LINE, /AGENTLORE_TOKEN/)
  const root = repo()
  const first = cliEnv(root, { PATH: pathWith(true) }, 'init')
  assert.equal(ci(first), 1, first.stdout)
  assert.ok(first.lines.length <= 7, first.stdout)
  // a later run that only moves the pins forward, or changes targets, does not repeat it
  writeFiles(root, { '.github/workflows/agentlore.yml': read(root, '.github/workflows/agentlore.yml').replaceAll(`@samthebuilder/agentlore@${V}`, '@samthebuilder/agentlore@0.0.1') })
  const again = cliEnv(root, { PATH: pathWith(true) }, 'init', '--targets', 'claude')
  assert.equal(again.code, 0, again.stderr)
  assert.match(again.stdout, /\.github\/workflows\/agentlore\.yml/)
  assert.equal(ci(again), 0, again.stdout)
  // not with --no-ci, and not when origin is on another host (no workflow is added)
  assert.equal(ci(cliEnv(repo(), { PATH: pathWith(true) }, 'init', '--no-ci')), 0)
  const lab = repo()
  git(lab, 'remote', 'add', 'origin', 'git@gitlab.com:team/app.git')
  const labInit = cliEnv(lab, { PATH: pathWith(true) }, 'init')
  assert.equal(ci(labInit), 0)
  // without the workflow nothing regenerates the files after a merge, so init doesn't promise "automatic"
  assert.doesNotMatch(labInit.stdout, /the rest is automatic/)
  assert.match(labInit.stdout, /no CI workflow, so after merges that change \.agentlore\/ run npx @samthebuilder\/agentlore compile and commit/)
  // the worst case stays within 7 lines: claude added to targets, --import, the PR lines and the CI line
  const most = cliEnv(repo({ 'AGENTS.md': '# Agents\n\n- Use pnpm, not npm. The lockfile is pnpm-lock.yaml.\n' }), { PATH: pathWith(true) }, 'init', '--import')
  assert.equal(most.code, 0, most.stderr)
  assert.equal(ci(most), 1, most.stdout)
  assert.equal(most.lines.length, 7, most.stdout)
})

test('without hooks no pull requests open by themselves, so init leaves the PR lines out', posix, () => {
  const r = cliEnv(repo(), { PATH: pathWith(true) }, 'init', '--no-ci', '--no-hooks')
  assert.equal(r.code, 0, r.stderr)
  assert.deepEqual(r.lines.filter((l) => /session ends|pause/.test(l)), [])
  assert.match(r.lines.at(-1), /^next: commit these files on a branch and open a pull request/)
})

test('init warns when gh is not on PATH, because auto-promote cannot open pull requests without it', posix, () => {
  const root = repo()
  const r = cliEnv(root, { PATH: pathWith(false) }, 'init', '--no-ci')
  assert.equal(r.code, 0, r.stderr)
  assert.match(r.stderr, /^agentlore: gh \(the GitHub CLI\) is not on PATH, so agentlore cannot open pull requests after your sessions; install it and run gh auth login$/m)
  assert.equal(JSON.parse(cliEnv(root, { PATH: pathWith(false) }, 'init', '--no-ci', '--json').stdout).gh, false)
  // not without hooks, not when auto-promote is off, not when origin is on another host (gh cannot help there)
  assert.doesNotMatch(cliEnv(repo(), { PATH: pathWith(false) }, 'init', '--no-ci', '--no-hooks').stderr, /gh \(the GitHub CLI\)/)
  writeFiles(root, { '.agentlore/config.json': JSON.stringify({ version: 1, targets: ['claude', 'agents'], promote: { auto: false } }) })
  assert.doesNotMatch(cliEnv(root, { PATH: pathWith(false) }, 'init', '--no-ci').stderr, /gh \(the GitHub CLI\)/)
  const lab = repo()
  git(lab, 'remote', 'add', 'origin', 'git@gitlab.com:team/app.git')
  assert.doesNotMatch(cliEnv(lab, { PATH: pathWith(false) }, 'init').stderr, /gh \(the GitHub CLI\)/)
  assert.doesNotMatch(cliEnv(repo(), { PATH: pathWith(true) }, 'init', '--no-ci').stderr, /gh \(the GitHub CLI\)/)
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
      SessionStart: [{ matcher: 'startup', hooks: [{ type: 'command', command: 'npx -y @samthebuilder/agentlore@0.0.1 hook session-start', timeout: 20 }] }],
      SessionEnd: [{ hooks: [{ type: 'command', command: 'npx -y @samthebuilder/agentlore@99.0.0 hook session-end', timeout: 15 }] }],
    },
  }
  const workflow = 'name: agentlore\n# my edit\njobs:\n  check:\n    steps:\n      - run: npx -y @samthebuilder/agentlore@0.0.1 lint\n'
  const root = repo({ '.claude/settings.json': JSON.stringify(settings, null, 2) + '\n', '.github/workflows/agentlore.yml': workflow })
  const r = cli(root, 'init')
  assert.equal(r.code, 0, r.stderr)
  const got = readJsonFile(root, '.claude/settings.json')
  // an installed command gets the current shape (silenced npx) and version; a newer agentlore's entry is left alone
  assert.deepEqual(got.hooks.SessionStart, [{ matcher: 'startup', hooks: [{ type: 'command', command: `npx -y @samthebuilder/agentlore@${V} hook session-start 2>/dev/null || true`, timeout: 20 }] }])
  assert.deepEqual(got.hooks.SessionEnd, settings.hooks.SessionEnd)
  assert.equal(read(root, '.github/workflows/agentlore.yml'), workflow.replace('@0.0.1', `@${V}`))
})

test('init renames the unscoped pins of builds before the scoped npm name, which no package of ours answers to', () => {
  const legacy = (/** @type {string} */ ver) => `npx -y agentlore@${ver}` // the spelling before the rename
  const settings = {
    hooks: {
      SessionStart: [{ hooks: [{ type: 'command', command: `${legacy('0.0.1')} hook session-start 2>/dev/null || true`, timeout: 15 }] }],
      SessionEnd: [{ hooks: [{ type: 'command', command: `${legacy('99.0.0')} hook session-end`, timeout: 15 }] }],
    },
  }
  const workflow = `name: agentlore\njobs:\n  check:\n    steps:\n      - run: ${legacy('0.0.1')} lint\n`
  const root = repo({ '.claude/settings.json': JSON.stringify(settings, null, 2) + '\n', '.github/workflows/agentlore.yml': workflow })
  const r = cli(root, 'init')
  assert.equal(r.code, 0, r.stderr)
  // an older entry gets the current command; a newer one keeps its version but gets the package name
  assert.deepEqual(readJsonFile(root, '.claude/settings.json').hooks, {
    SessionStart: [ours('session-start')],
    SessionEnd: [{ hooks: [{ type: 'command', command: 'npx -y @samthebuilder/agentlore@99.0.0 hook session-end', timeout: 15 }] }],
  })
  assert.equal(read(root, '.github/workflows/agentlore.yml'), workflow.replace(legacy('0.0.1'), `npx -y @samthebuilder/agentlore@${V}`))
  assert.equal(cli(root, 'uninstall').code, 0)
  assert.equal(existsSync(join(root, '.claude', 'settings.json')) && /agentlore/.test(read(root, '.claude/settings.json')), false)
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
  assert.ok(r.lines.length <= 7, r.stdout)
  assert.match(r.stdout, /imported 4 rules from CLAUDE\.md, AGENTS\.md \(skipped 1 .*\); the original lines are still there: npx @samthebuilder\/agentlore init --import --remove-originals deletes exactly those\n/)

  const files = readdirSync(join(root, '.agentlore', 'rules')).filter((f) => f.endsWith('.md')).sort()
  assert.deepEqual(files, ['never-commit-env-files.md', 'prefer-small-pull-requests.md', 'run-the-tests-with-pnpm-test-before-pushing.md', 'use-pnpm-not-npm.md'])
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

test('--import --remove-originals deletes exactly the imported bullet lines, and cleans up after a plain --import', () => {
  const claude = [
    '# Project',
    '',
    'Some intro text.',
    '- Use pnpm, not npm. The lockfile is pnpm-lock.yaml.',
    '- Run the tests with',
    '  `pnpm test` before pushing.',
    '- Group related changes:',
    '  - one topic per pull request',
    '- Ask ops@example.com for access.',
    '',
    '```sh',
    '- not a bullet, it is code',
    '```',
    '',
  ].join('\r\n')
  const agents = '# Agents\n\n- Use pnpm, not npm. The lockfile is pnpm-lock.yaml.\n- Prefer small pull requests, e.g. under 400 lines.\n\nEnd.'
  const root = repo({ 'CLAUDE.md': claude, 'AGENTS.md': agents })
  const r = cli(root, 'init', '--import', '--remove-originals', '--no-ci')
  assert.equal(r.code, 0, r.stderr)
  assert.match(r.stdout, /imported 4 rules from CLAUDE\.md, AGENTS\.md and removed 4 original bullets from CLAUDE\.md, AGENTS\.md \(skipped 1 .*\); kept 1 original bullet with nested lines, delete those yourself\n/)

  const outside = (/** @type {string} */ rel) => read(root, rel).slice(0, read(root, rel).indexOf(BEGIN))
  // CLAUDE.md: the two imported bullets (one wrapped over two lines) are gone; the bullet with a nested list, the
  // skipped one with an email, the code block, the intro and the CRLF line endings stay
  // (compile then appends the block after one blank line, as it does for any file without one)
  assert.equal(outside('CLAUDE.md'), [
    '# Project', '', 'Some intro text.', '- Group related changes:', '  - one topic per pull request', '- Ask ops@example.com for access.',
    '', '```sh', '- not a bullet, it is code', '```',
  ].join('\r\n') + '\n\n')
  // AGENTS.md: its copy of the pnpm rule goes too (it is the same imported rule), and so does the new one
  assert.equal(outside('AGENTS.md'), '# Agents\n\n\nEnd.\n\n')
  assert.match(read(root, 'CLAUDE.md'), /## Rules\n- Group related changes:\n/)
  assert.ok(existsSync(join(root, '.agentlore', 'rules', 'group-related-changes.md')))

  // a plain --import first, then --remove-originals: the lines identical to an imported rule go; a line whose rule the
  // team has since edited stays
  const migration = '- Keep every database migration reversible with a down step.\n'
  const later = repo({ 'CLAUDE.md': `# P\n\n- Use pnpm, not npm. The lockfile is pnpm-lock.yaml.\n${migration}` })
  assert.equal(cli(later, 'init', '--import', '--no-ci').code, 0)
  const edited = '---\nid: keep-every-database-migration-reversible\ntitle: Keep every database migration reversible with a down step\nstatus: approved\norigin: import\n---\nAlways.\n'
  writeFiles(later, { '.agentlore/rules/keep-every-database-migration-reversible.md': edited })
  const clean = cli(later, 'init', '--remove-originals', '--no-ci') // implies --import
  assert.equal(clean.code, 0, clean.stderr)
  assert.match(clean.stdout, /nothing new to import; removed 1 original bullet from CLAUDE\.md \(already team rules\)/)
  assert.ok(read(later, 'CLAUDE.md').startsWith(`# P\n\n${migration}\n${BEGIN}`))
  assert.deepEqual(cli(later, 'init', '--import', '--remove-originals', '--no-ci').lines, ['agentlore: already set up for claude; nothing to change'])
})

test('bulletLines, bulletItems, removeBullets and splitSentence', () => {
  assert.deepEqual(bulletLines('- a b\n  c\n+ d\n  - e\n  f\n---\n* * *\n- @docs/x.md\n- [link](http://x)\n~~~\n- g\n~~~\n'), ['a b c', 'd'])
  const text = `- one\r\n  wrapped\r\n${BEGIN}\r\n- generated\r\n<!-- agentlore:end -->\r\n* two\r\n- [ ] task\r\n`
  const items = bulletItems(text)
  assert.deepEqual(items, [{ text: 'one wrapped', start: 0, end: 1 }, { text: 'two', start: 5, end: 5 }])
  assert.deepEqual(removeBullets(text, items), { text: `${BEGIN}\r\n- generated\r\n<!-- agentlore:end -->\r\n- [ ] task\r\n`, removed: 2, kept: 0 })
  assert.deepEqual(removeBullets('- a\n  - child\n- b', bulletItems('- a\n  - child\n- b')), { text: '- a\n  - child', removed: 1, kept: 1 })

  assert.deepEqual(splitSentence('Use X, e.g. for Y. Then Z.'), { title: 'Use X, e.g. for Y', body: 'Then Z.' })
  assert.deepEqual(splitSentence('No period here'), { title: 'No period here', body: '' })
  assert.deepEqual(splitSentence('See src/a.ts first.'), { title: 'See src/a.ts first', body: '' })
  assert.deepEqual(splitSentence('Never commit .env files! Use .env.example instead.'), { title: 'Never commit .env files!', body: 'Use .env.example instead.' })
  assert.deepEqual(splitSentence('Compare speed vs. size. Then pick.'), { title: 'Compare speed vs. size', body: 'Then pick.' })
  assert.deepEqual(splitSentence('Avoid the canvas. Etc.'), { title: 'Avoid the canvas', body: 'Etc.' }) // "canvas." is no "vs."
  // "do X - why": the reason becomes the body; a tool name keeps its lower case
  assert.deepEqual(splitSentence('Never commit .env files - they hold local secrets'), { title: 'Never commit .env files', body: 'They hold local secrets.' })
  assert.deepEqual(splitSentence('Use pnpm for installs \u2014 pnpm keeps the lockfile small.'), { title: 'Use pnpm for installs', body: 'pnpm keeps the lockfile small.' })
  assert.deepEqual(splitSentence('Name files in kebab-case - always'), { title: 'Name files in kebab-case - always', body: '' }) // a one-word tail
  assert.deepEqual(splitSentence('Run the `a - b` script before you push'), { title: 'Run the `a - b` script before you push', body: '' }) // inside code
  assert.deepEqual(splitSentence('**Tests** - run pnpm test'), { title: '**Tests** - run pnpm test', body: '' }) // a short label
})

test('imported rules get short slugs cut at a word', () => {
  assert.equal(ruleSlug('Prefer small pull requests, e.g. under 400 lines'), 'prefer-small-pull-requests')
  assert.equal(ruleSlug('Run the tests with `pnpm test` before pushing'), 'run-the-tests-with-pnpm-test-before-pushing')
  assert.equal(ruleSlug('Never commit .env files!'), 'never-commit-env-files')
  assert.equal(ruleSlug('Use the shared logger (src/log.ts) for every message'), 'use-the-shared-logger-for-every-message')
  const long = ruleSlug('Always validate request bodies against the shared schema before they reach any handler code')
  assert.equal(long, 'always-validate-request-bodies-against') // cut at a word, not ending on "the"
  assert.ok(long.length <= 48)
  assert.equal(ruleSlug('Item prices are integers in cents'), 'item-prices-are-integers-in-cents')
  assert.equal(ruleSlug('e.g. this'), 'e-g-this')
  assert.equal(ruleSlug('!!!'), 'item')

  const root = repo({ 'CLAUDE.md': '- Prefer small pull requests, e.g. under 400 lines.\n- Prefer small pull requests (always).\n' })
  writeFiles(root, { '.agentlore/rules/prefer-small-pull-requests.md': '---\nid: prefer-small-pull-requests\ntitle: Something else entirely\nstatus: approved\n---\n' })
  assert.equal(cli(root, 'init', '--import', '--no-ci').code, 0)
  const ids = readdirSync(join(root, '.agentlore', 'rules')).filter((f) => f.endsWith('.md')).sort()
  assert.deepEqual(ids, ['prefer-small-pull-requests-2.md', 'prefer-small-pull-requests-3.md', 'prefer-small-pull-requests.md'])
})

test('in an AGENTS.md-only repo init adds the claude target, since the hooks are for Claude Code', posix, () => {
  const root = repo({ 'AGENTS.md': '# Agents\n' })
  const r = cliEnv(root, { PATH: pathWith(true) }, 'init', '--no-ci')
  assert.equal(r.code, 0, r.stderr)
  assert.equal(r.lines[0], 'agentlore: set up for claude, agents (claude added: the hooks are for Claude Code, which reads the team rules from CLAUDE.md)')
  assert.match(r.lines[1], /^wrote /)
  assert.deepEqual(readJsonFile(root, '.agentlore/config.json').targets, ['claude', 'agents'])
  assert.ok(read(root, 'CLAUDE.md').includes(BEGIN))
  assert.deepEqual(JSON.parse(cliEnv(repo({ 'AGENTS.md': '# A\n' }), { PATH: pathWith(true) }, 'init', '--no-ci', '--json').stdout).addedTargets, ['claude'])

  // without hooks there is nothing for Claude Code to pick up: targets stay as detected
  const plain = repo({ 'AGENTS.md': '# Agents\n' })
  assert.equal(cliEnv(plain, { PATH: pathWith(true) }, 'init', '--no-ci', '--no-hooks').code, 0)
  assert.deepEqual(readJsonFile(plain, '.agentlore/config.json').targets, ['agents'])
  assert.equal(existsSync(join(plain, 'CLAUDE.md')), false)

  // explicit --targets win, with a warning
  const chosen = repo({ 'AGENTS.md': '# Agents\n' })
  const w = cliEnv(chosen, { PATH: pathWith(true) }, 'init', '--no-ci', '--targets', 'agents')
  assert.equal(w.code, 0, w.stderr)
  assert.deepEqual(readJsonFile(chosen, '.agentlore/config.json').targets, ['agents'])
  assert.match(w.stderr, /^agentlore: the Claude Code hooks are installed but the claude target is off, so Claude Code never loads the team rules/m)
})

test('with agentlore as a devDependency the hooks run node_modules/.bin/agentlore first, then fall back to npx', posix, () => {
  const root = repo({ 'package.json': JSON.stringify({ name: 'app', devDependencies: { '@samthebuilder/agentlore': `^${V}` } }) })
  assert.equal(hasLocalAgentlore(root), true)
  // a dependency named plain "agentlore" is some other npm package, not this one
  assert.equal(hasLocalAgentlore(repo({ 'package.json': JSON.stringify({ devDependencies: { agentlore: '1.0.0' } }) })), false)
  assert.equal(cli(root, 'init', '--no-ci').code, 0)
  const command = readJsonFile(root, '.claude/settings.json').hooks.SessionStart[0].hooks[0].command
  assert.equal(command, hookCommand(V, 'session-start', true))
  assert.equal(command, `if [ -x "$CLAUDE_PROJECT_DIR/node_modules/.bin/agentlore" ]; then "$CLAUDE_PROJECT_DIR/node_modules/.bin/agentlore" hook session-start; else npx -y @samthebuilder/agentlore@${V} hook session-start; fi 2>/dev/null || true`)

  // the local bin runs when it is installed; npx only when it is not (or CLAUDE_PROJECT_DIR is unset); always exit 0
  writeFiles(root, { '.agentlore/rules/small-prs.md': '---\nid: small-prs\ntitle: Keep pull requests small\n---\n' })
  const bin = plainDir()
  writeFileSync(join(bin, 'npx'), '#!/bin/sh\necho npx-ran\nexit 1\n', { mode: 0o755 })
  const sh = (/** @type {Record<string, string>} */ extra) => spawnSync('/bin/sh', ['-c', command], {
    cwd: root, encoding: 'utf8', input: JSON.stringify({ cwd: root }), env: { ...env(), PATH: `${bin}${delimiter}/usr/bin${delimiter}/bin`, ...extra },
  })
  let r = sh({ CLAUDE_PROJECT_DIR: root })
  assert.deepEqual([r.status, r.stdout, r.stderr], [0, 'npx-ran\n', ''], 'not installed yet: npx')
  mkdirSync(join(root, 'node_modules', '.bin'), { recursive: true })
  writeFileSync(join(root, 'node_modules', '.bin', 'agentlore'), `#!/bin/sh\nexec '${process.execPath}' '${BIN}' "$@"\n`, { mode: 0o755 })
  r = sh({ CLAUDE_PROJECT_DIR: root })
  assert.equal(r.status, 0)
  assert.match(JSON.parse(r.stdout).hookSpecificOutput.additionalContext, /Keep pull requests small/)
  r = sh({ CLAUDE_PROJECT_DIR: '' })
  assert.deepEqual([r.status, r.stdout], [0, 'npx-ran\n'], 'CLAUDE_PROJECT_DIR unset: npx')

  // dropping the devDependency turns the entries back into the npx shape on the next init; uninstall finds both shapes
  writeFiles(root, { 'package.json': JSON.stringify({ name: 'app' }) })
  assert.equal(cli(root, 'init', '--no-ci').code, 0)
  assert.deepEqual(readJsonFile(root, '.claude/settings.json').hooks.SessionStart, [ours('session-start')])
  writeFiles(root, { 'package.json': JSON.stringify({ name: 'app', dependencies: { '@samthebuilder/agentlore': V } }) })
  assert.equal(cli(root, 'init', '--no-ci').code, 0)
  assert.equal(readJsonFile(root, '.claude/settings.json').hooks.SessionEnd[0].hooks[0].command, hookCommand(V, 'session-end', true))
  assert.equal(cli(root, 'uninstall').code, 0)
  assert.equal(existsSync(join(root, '.claude', 'settings.json')) && /agentlore/.test(read(root, '.claude/settings.json')), false)
})

test('hook command shapes: parse, upgrade, and leave a newer or hand-written command alone', () => {
  for (const local of [false, true]) {
    for (const sub of ['session-start', 'session-end']) assert.deepEqual(parseInstalled(hookCommand('1.2.3', sub, local)), { ver: '1.2.3', sub })
  }
  assert.deepEqual(parseInstalled('npx -y @samthebuilder/agentlore@0.0.1 hook session-end'), { ver: '0.0.1', sub: 'session-end' }) // pre-wrapper shape
  assert.equal(parseInstalled('node ./bin/agentlore.js hook session-start'), null)
  assert.equal(upgradeCommand(hookCommand('0.0.1', 'session-start'), V, true), hookCommand(V, 'session-start', true))
  assert.equal(upgradeCommand(hookCommand('0.0.1', 'session-start', true), V, false), hookCommand(V, 'session-start'))
  assert.equal(upgradeCommand(hookCommand('99.0.0', 'session-end', true), V, false), hookCommand('99.0.0', 'session-end', true))
  assert.equal(upgradeCommand('my-wrapper npx -y @samthebuilder/agentlore@0.0.1 hook session-start', V), `my-wrapper npx -y @samthebuilder/agentlore@${V} hook session-start`)
  const text = /** @type {string} */ (installHooks('{\n  "env": { "A": "1" }\n}\n', V, { local: true }))
  assert.equal(JSON.parse(text).hooks.SessionEnd[0].hooks[0].command, hookCommand(V, 'session-end', true))
  assert.equal(installHooks(text, V, { local: true }), null)
})

test('init --help lists --remove-originals and writes nothing; a typo in it is rejected', () => {
  const root = repo()
  const r = cli(root, 'init', '--import', '--remove-originals', '--help')
  assert.equal(r.code, 0, r.stderr)
  assert.match(r.stdout, /--remove-originals {2}also delete the bullet lines that are imported rules now/)
  assert.equal(existsSync(join(root, '.agentlore')), false)
  const typo = cli(root, 'init', '--remove-original')
  assert.equal(typo.code, 2)
  assert.match(typo.stderr, /unknown flag --remove-original\b/)
  assert.equal(existsSync(join(root, '.agentlore')), false)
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
