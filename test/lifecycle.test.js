import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { withoutBlock, withoutHooks } from '../src/commands/uninstall.js'

const BIN = new URL('../bin/agentlore.js', import.meta.url).pathname

function sandbox() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'agentlore-life-')))
  const home = join(base, 'home')
  mkdirSync(home)
  writeFileSync(join(home, '.gitconfig'), '[user]\n\tname = Test User\n\temail = test@example.invalid\n[init]\n\tdefaultBranch = main\n')
  const env = { ...process.env, HOME: home, AGENTLORE_HOME: join(base, 'state'), CLAUDE_CONFIG_DIR: join(home, '.claude'), CODEX_HOME: join(home, '.codex'), GIT_CONFIG_GLOBAL: join(home, '.gitconfig'), GIT_CONFIG_NOSYSTEM: '1' }
  const root = join(base, 'repo')
  mkdirSync(root)
  spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: root, env })
  writeFileSync(join(root, 'CLAUDE.md'), '# Project\n\nKeep this.\n')
  mkdirSync(join(root, '.claude'))
  writeFileSync(join(root, '.claude', 'settings.json'), JSON.stringify({ permissions: { allow: ['Bash(ls:*)'] }, hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'echo mine' }] }] } }, null, 2) + '\n')
  /** @param {string[]} args */
  const cli = (...args) => spawnSync(process.execPath, [BIN, ...args], { cwd: root, env, encoding: 'utf8' })
  return { root, env, cli }
}

test('init, pause, resume, uninstall round trip keeps the user\'s own content', () => {
  const { root, cli } = sandbox()
  assert.equal(cli('init').status, 0)
  assert.ok(existsSync(join(root, '.github', 'workflows', 'agentlore.yml')))
  assert.match(readFileSync(join(root, '.claude', 'settings.json'), 'utf8'), /npx -y @samthebuilder\/agentlore@[\d.]+ hook session-start/)

  const p = cli('pause')
  assert.equal(p.status, 0)
  assert.match(p.stdout, /paused/)
  assert.match(cli('pause').stdout, /already paused/)
  assert.match(cli('resume').stdout, /resumed/)
  assert.match(cli('resume').stdout, /not paused/)

  const dry = cli('uninstall', '--dry-run')
  assert.equal(dry.status, 0)
  assert.match(dry.stdout, /would/)
  assert.ok(existsSync(join(root, '.github', 'workflows', 'agentlore.yml')))

  assert.equal(cli('uninstall').status, 0)
  assert.equal(existsSync(join(root, '.github', 'workflows', 'agentlore.yml')), false)
  const settings = JSON.parse(readFileSync(join(root, '.claude', 'settings.json'), 'utf8'))
  assert.deepEqual(settings.permissions, { allow: ['Bash(ls:*)'] })
  assert.deepEqual(settings.hooks, { SessionStart: [{ hooks: [{ type: 'command', command: 'echo mine' }] }] })
  const claude = readFileSync(join(root, 'CLAUDE.md'), 'utf8')
  assert.equal(claude, '# Project\n\nKeep this.\n')
  assert.equal(existsSync(join(root, 'AGENTS.md')), false) // created only by agentlore, so removed
  assert.ok(existsSync(join(root, '.agentlore', 'config.json'))) // rules stay without --purge
  assert.equal(cli('uninstall', '--purge').status, 0)
  assert.equal(existsSync(join(root, '.agentlore')), false)
})

test('init skips the GitHub workflow when origin is not on GitHub', () => {
  const { root, cli, env } = sandbox()
  spawnSync('git', ['remote', 'add', 'origin', 'git@gitlab.com:team/app.git'], { cwd: root, env })
  const r = cli('init')
  assert.equal(r.status, 0)
  assert.equal(existsSync(join(root, '.github', 'workflows', 'agentlore.yml')), false)
  assert.match(r.stderr, /not on GitHub/)
  assert.equal(cli('init', '--ci').status, 0)
  assert.ok(existsSync(join(root, '.github', 'workflows', 'agentlore.yml')))
})

test('paused hook does not start a background run', () => {
  const { root, cli } = sandbox()
  cli('init')
  cli('pause')
  const r = spawnSync(process.execPath, [BIN, 'hook', 'session-end'], { cwd: root, input: '{}', encoding: 'utf8', env: { ...process.env, ...sandbox().env, AGENTLORE_AUTO: '0' } })
  assert.equal(r.status, 0)
  assert.equal(r.stdout, '')
})

test('withoutHooks and withoutBlock helpers', () => {
  assert.equal(withoutHooks('{"hooks":{"SessionEnd":[{"hooks":[{"type":"command","command":"npx -y @samthebuilder/agentlore@0.1.0 hook session-end"}]}]}}'), '{}') // no newline was there
  assert.equal(withoutHooks('{"a":1}'), null)
  assert.equal(withoutBlock('A\n\n<!-- agentlore:begin -->\nx\n<!-- agentlore:end -->\n'), 'A\n')
  assert.equal(withoutBlock('<!-- agentlore:begin -->\nx\n<!-- agentlore:end -->\n'), '')
  assert.equal(withoutBlock('no block'), null)
})

test('withoutBlock finds the block the way compile does', () => {
  const B = '<!-- agentlore:begin -->'
  const E = '<!-- agentlore:end -->'
  // A marker inside a line of rule text is not the end of the block.
  assert.equal(withoutBlock(`A\n\n${B}\n- Never write "${E}" in docs.\n- Second rule.\n${E}\n`), 'A\n')
  // Documentation quoting the markers in a code fence stays; only the real block goes.
  const docs = `# Docs\n\n\`\`\`\n${B}\n(the team block)\n${E}\n\`\`\`\n`
  assert.equal(withoutBlock(`${docs}\n${B}\nx\n${E}\n`), docs)
  assert.equal(withoutBlock(docs), null)
  // A block an older version cut short at a marker in rule text: everything from the first BEGIN to the last END.
  assert.equal(withoutBlock(`A\n\n${B}\nx\n${E}\nleftover\n${E}\n`), 'A\n')
  // Text after the block stays a separate paragraph; a file that only had the block afterwards keeps the rest.
  assert.equal(withoutBlock(`Intro.\n\n${B}\nx\n${E}\n\nOutro.\n`), 'Intro.\n\nOutro.\n')
  assert.equal(withoutBlock(`${B}\nx\n${E}\n\nOutro.\n`), 'Outro.\n')
  assert.equal(withoutBlock(`A\r\n\r\n${B}\r\nx\r\n${E}\r\n`), 'A\r\n')
  assert.equal(withoutBlock(`A ${B} inline ${E}\n`), null)
})

test('uninstall keeps a CLAUDE.md example of the markers and removes only the block', () => {
  const { root, cli } = sandbox()
  const mine = '# Project\n\nKeep this.\n\n```md\n<!-- agentlore:begin -->\nexample\n<!-- agentlore:end -->\n```\n'
  writeFileSync(join(root, 'CLAUDE.md'), mine)
  assert.equal(cli('init', '--no-ci').status, 0)
  assert.match(readFileSync(join(root, 'CLAUDE.md'), 'utf8'), /# Team context/)
  assert.equal(cli('uninstall').status, 0)
  assert.equal(readFileSync(join(root, 'CLAUDE.md'), 'utf8'), mine)
})
