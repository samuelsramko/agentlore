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
export const ctxDir = (root) => join(root, '.teamctx')
/** @param {string} root */
export const rulesDir = (root) => join(root, '.teamctx', 'rules')
/** @param {string} root */
export const decisionsDir = (root) => join(root, '.teamctx', 'decisions')
/** @param {string} root */
export const configFile = (root) => join(root, '.teamctx', 'config.json')

export const home = () => process.env.HOME || homedir()
export const teamctxHome = () => process.env.TEAMCTX_HOME || join(home(), '.teamctx')

/** Stable per-repo key: slug of the origin URL (or root path) + 8 hex of sha1(root). @param {string} root */
export function repoKey(root) {
  const origin = run('git', ['config', '--get', 'remote.origin.url'], { cwd: root, timeout: 5000 }).stdout.trim()
  const base = slugify((origin || root).replace(/\.git$/, '').split(/[/:]/).slice(-2).join('-'), 40)
  return `${base}-${sha1(root).slice(0, 8)}`
}

/** Private per-repo state dir, created with mode 700. @param {string} root */
export function stateDir(root) {
  const dir = join(teamctxHome(), 'state', repoKey(root))
  ensurePrivateDir(join(teamctxHome(), 'state'))
  ensurePrivateDir(dir)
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
