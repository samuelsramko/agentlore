// Shared helpers for command tests: temp git repos and a CLI runner that never touches the real home.
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const BIN = fileURLToPath(new URL('../bin/agentlore.js', import.meta.url))
/** @type {string[]} */
const made = []
/** @param {string} prefix */
const tempDir = (prefix) => { const d = realpathSync(mkdtempSync(join(tmpdir(), prefix))); made.push(d); return d }
/** Removes every temp dir made by these helpers; call it from after(). */
export const cleanup = () => { for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true }); ENV = null }

/** @type {Record<string, string|undefined>|null} */
let ENV = null
/** Environment with HOME, AGENTLORE_HOME and CLAUDE_CONFIG_DIR in a temp dir, so the real home is never touched. */
export function env() {
  if (ENV) return ENV
  const home = tempDir('agentlore-home-')
  ENV = {
    ...process.env,
    HOME: home,
    AGENTLORE_HOME: join(home, '.agentlore'),
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
    CODEX_HOME: join(home, '.codex'),
    GIT_CONFIG_NOSYSTEM: '1',
  }
  return ENV
}

/** @param {string} cwd @param {...string} args */
export function git(cwd, ...args) {
  const r = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], { cwd, env: env(), encoding: 'utf8' })
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`)
  return r.stdout
}

/** @param {string} root @param {Record<string, string>} files */
export function writeFiles(root, files) {
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true })
    writeFileSync(join(root, rel), text)
  }
}

/** A temp git repo with the given files. @param {Record<string, string>} [files] @param {string} [branch] */
export function repo(files = {}, branch = 'main') {
  const root = tempDir('agentlore-repo-')
  git(root, 'init', '-q', '-b', branch)
  writeFiles(root, files)
  return root
}

/** A temp directory that is not a git repo. */
export const plainDir = () => tempDir('agentlore-plain-')

/** Runs bin/agentlore.js in cwd. @param {string} cwd @param {...string} args */
export function cli(cwd, ...args) {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd, env: env(), encoding: 'utf8' })
  return { code: r.status, stdout: r.stdout, stderr: r.stderr, lines: r.stdout.split('\n').filter(Boolean) }
}

/** Every file under root except .git, as { rel: content }. @param {string} root */
export function snapshot(root) {
  /** @type {Record<string, string>} */
  const out = {}
  const walk = (/** @type {string} */ dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name)
      if (e.isDirectory()) { if (e.name !== '.git') walk(p) } else out[relative(root, p)] = readFileSync(p, 'utf8')
    }
  }
  walk(root)
  return out
}

/** @param {string} root @param {string} rel */
export const read = (root, rel) => readFileSync(join(root, rel), 'utf8')
/** @param {string} root @param {string} rel */
export const readJsonFile = (root, rel) => JSON.parse(read(root, rel))
