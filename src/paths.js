import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { ensurePrivateDir, run, sha1, slugify } from './util.js'

/** Walks up from cwd to the directory containing .git. @param {string} cwd @returns {string} '' if none */
export function findRoot(cwd) {
  let dir = resolve(cwd)
  for (;;) {
    if (existsSync(join(dir, '.git'))) return dir
    const up = dirname(dir)
    if (up === dir) return ''
    dir = up
  }
}

/** @param {string} root */
export const ctxDir = (root) => join(root, '.agentlore')
/** @param {string} root */
export const rulesDir = (root) => join(root, '.agentlore', 'rules')
/** @param {string} root */
export const decisionsDir = (root) => join(root, '.agentlore', 'decisions')
/** One small file per developer who confirmed a rule or decision (see SPEC.md "Confirmation"). @param {string} root */
export const confirmationsDir = (root) => join(root, '.agentlore', 'confirmations')
/** @param {string} root */
export const configFile = (root) => join(root, '.agentlore', 'config.json')

export const home = () => process.env.HOME || homedir()
export const agentloreHome = () => process.env.AGENTLORE_HOME || join(home(), '.agentlore')

/** @type {Map<string, string>} */
const keyCache = new Map()

/** Stable per-repo key: slug of the origin URL (or root path) + 8 hex of sha1(root). Cached per process. @param {string} root */
export function repoKey(root) {
  const hit = keyCache.get(root)
  if (hit) return hit
  const origin = run('git', ['config', '--get', 'remote.origin.url'], { cwd: root, timeout: 5000 }).stdout.trim()
  const base = slugify((origin || root).replace(/\.git$/, '').split(/[/:]/).slice(-2).join('-'), 40)
  const key = `${base}-${sha1(root).slice(0, 8)}`
  keyCache.set(root, key)
  return key
}

/** @type {Map<string, string>} */
const dirCache = new Map()

/** Private per-repo state dir, created with mode 700. Cached per process and $AGENTLORE_HOME. @param {string} root */
export function stateDir(root) {
  const cacheKey = `${agentloreHome()}\0${root}`
  const hit = dirCache.get(cacheKey)
  if (hit) return hit
  const dir = join(agentloreHome(), 'state', repoKey(root))
  ensurePrivateDir(join(agentloreHome(), 'state'))
  ensurePrivateDir(dir)
  dirCache.set(cacheKey, dir)
  return dir
}

export const claudeDir = () => process.env.CLAUDE_CONFIG_DIR || join(home(), '.claude')

/** Claude Code's per-project directory key: the root with every non-alphanumeric char replaced by '-'. @param {string} root */
export const claudeProjectKey = (root) => resolve(root).replace(/[^A-Za-z0-9]/g, '-')

/** @param {string} root */
export const claudeMemoryDir = (root) => join(claudeDir(), 'projects', claudeProjectKey(root), 'memory')

export const codexDir = () => process.env.CODEX_HOME || join(home(), '.codex')

/** Replaces the home directory prefix with ~ for display. @param {string} p */
export function tildify(p) {
  const h = home()
  return p.startsWith(h) ? '~' + p.slice(h.length) : p
}
