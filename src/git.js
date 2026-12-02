// Small helpers over `git` for promote, hooks and status. Every function returns a value or an exit code; nothing throws.
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs'
import { devNull } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { run } from './util.js'

/** Never prompt for credentials, never download LFS objects into a temporary worktree. */
const ENV = { GIT_TERMINAL_PROMPT: '0', GIT_LFS_SKIP_SMUDGE: '1', GIT_OPTIONAL_LOCKS: '0' }

/** `-c core.hooksPath=<nowhere>`: the user's git hooks (husky, lefthook, our own post-commit) never run for teamctx's commits. */
export const NO_HOOKS = ['-c', `core.hooksPath=${devNull}`]

/**
 * @param {string[]} args @param {string} cwd @param {{ timeout?: number, env?: Record<string, string> }} [opts]
 * @returns {{ code: number, stdout: string, stderr: string }}
 */
export function git(args, cwd, opts = {}) {
  return run('git', args, { cwd, timeout: opts.timeout ?? 60_000, env: { ...ENV, ...(opts.env || {}) } })
}

/** @param {{ code: number, stdout: string }} r */
const value = (r) => (r.code === 0 ? r.stdout.trim() : '')

/** First non-empty line of an error output, for short messages. @param {string} s */
export const firstLine = (s) => String(s ?? '').split('\n').map((l) => l.trim()).find(Boolean)?.slice(0, 200) || ''

/** @param {string} root @param {string} key */
export const configValue = (root, key) => value(git(['config', '--get', key], root, { timeout: 5000 }))

/** git user.name ('' if unset). @param {string} root */
export const userName = (root) => configValue(root, 'user.name')

/** @param {string} root */
export const originUrl = (root) => configValue(root, 'remote.origin.url')

/** The branch origin/HEAD points to, from the local ref or (one network call) `ls-remote --symref`. '' if unknown. @param {string} root */
export function remoteHead(root) {
  const local = value(git(['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], root, { timeout: 5000 }))
  if (local) return local.replace(/^origin\//, '')
  const r = git(['ls-remote', '--symref', 'origin', 'HEAD'], root, { timeout: 30_000 })
  const m = r.stdout.match(/^ref:\s+refs\/heads\/(\S+)\s+HEAD/m)
  return m ? m[1] : ''
}

/** The base branch: config `promote.base`, else origin/HEAD, else "main". @param {string} root @param {any} [config] */
export function defaultBranch(root, config) {
  const b = config?.promote?.base
  return (typeof b === 'string' && b.trim()) || remoteHead(root) || 'main'
}

/** Fetches one branch of origin into refs/remotes/origin/<branch>. Never touches the working tree. @param {string} root @param {string} branch */
export const fetchBranch = (root, branch) =>
  git(['fetch', '--quiet', '--no-tags', '--no-recurse-submodules', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`], root, { timeout: 120_000 })

/** @param {string} cwd @param {string} ref @returns {string} commit sha or '' */
export const revParse = (cwd, ref) => value(git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], cwd, { timeout: 5000 }))

/** @param {string} cwd @param {string} ref @param {string} path */
export const fileExistsAt = (cwd, ref, path) => git(['cat-file', '-e', `${ref}:${path}`], cwd, { timeout: 5000 }).code === 0

/** Adds a detached worktree at `startPoint` (no local branch is created; no checkout hooks run). @param {string} root @param {string} dir @param {string} startPoint */
export const worktreeAdd = (root, dir, startPoint) =>
  git([...NO_HOOKS, 'worktree', 'add', '--detach', '--quiet', dir, startPoint], root, { timeout: 300_000 })

/** Removes a worktree and its directory, even when it is dirty or half-created. @param {string} root @param {string} dir @returns {number} */
export function worktreeRemove(root, dir) {
  const r = git(['worktree', 'remove', '--force', '--force', dir], root, { timeout: 60_000 })
  if (existsSync(dir)) { try { rmSync(dir, { recursive: true, force: true }) } catch {} }
  if (r.code !== 0) git(['worktree', 'prune'], root, { timeout: 30_000 })
  return existsSync(dir) ? 1 : 0
}

/** `-c` options for commits: hooks off, a fallback identity, and (unattended) no signing prompts. @param {string} cwd @param {boolean} [sign] */
function commitOptions(cwd, sign = true) {
  const opts = [...NO_HOOKS]
  if (!configValue(cwd, 'user.name')) opts.push('-c', 'user.name=teamctx')
  if (!configValue(cwd, 'user.email')) opts.push('-c', 'user.email=teamctx@localhost')
  if (!sign) opts.push('-c', 'commit.gpgsign=false')
  return opts
}

/**
 * Stages `paths` (additions, changes, deletions) and commits. Returns 0 when committed, 1 when there was nothing to commit.
 * @param {string} cwd @param {string[]} paths @param {string} message @param {{ sign?: boolean }} [opts]
 * @returns {{ code: number, stdout: string, stderr: string }}
 */
export function commit(cwd, paths, message, opts = {}) {
  const add = git(['add', '-A', '--', ...paths], cwd)
  if (add.code !== 0) return add
  if (git(['diff', '--cached', '--quiet'], cwd).code === 0) return { code: 1, stdout: '', stderr: 'nothing to commit' }
  return git([...commitOptions(cwd, opts.sign !== false), 'commit', '--quiet', '--no-verify', '-m', message], cwd)
}

/**
 * Merges `ref` into HEAD of `cwd`. Conflicts only in files for which `regenerated(path)` is true are resolved with
 * `ref`'s side (the caller recompiles them); any other conflict aborts the merge and leaves HEAD as it was.
 * @param {string} cwd @param {string} ref @param {(path: string) => boolean} regenerated @param {string} message @param {{ sign?: boolean }} [opts]
 * @returns {boolean} true when HEAD now contains `ref`
 */
export function mergeInto(cwd, ref, regenerated, message, opts = {}) {
  const c = commitOptions(cwd, opts.sign !== false)
  if (git([...c, 'merge', '--quiet', '--no-edit', '-m', message, ref], cwd).code === 0) return true
  const conflicted = value(git(['diff', '--name-only', '--diff-filter=U'], cwd)).split('\n').filter(Boolean)
  if (conflicted.length && conflicted.every(regenerated) &&
      git(['checkout', '--theirs', '--', ...conflicted], cwd).code === 0 &&
      git(['add', '--', ...conflicted], cwd).code === 0 &&
      git([...c, 'commit', '--quiet', '--no-edit', '--no-verify'], cwd).code === 0) return true
  git(['merge', '--abort'], cwd)
  return false
}

/** Pushes HEAD of `cwd` to origin/<branch> (fast-forward only). @param {string} cwd @param {string} branch */
export const push = (cwd, branch) =>
  git([...NO_HOOKS, 'push', '--quiet', '--no-verify', 'origin', `HEAD:refs/heads/${branch}`], cwd, { timeout: 120_000 })

/** Creates a local branch at `sha` (used when there is no remote). @param {string} root @param {string} branch @param {string} sha */
export const createBranch = (root, branch, sha) => git(['branch', '--quiet', branch, sha], root)

/**
 * Number of files under `paths` that `headRef` changes relative to its merge base with `baseRef` (no working tree needed).
 * @param {string} cwd @param {string} baseRef @param {string} headRef @param {string[]} paths
 */
export function countChanged(cwd, baseRef, headRef, paths) {
  const r = git(['diff', '--name-only', `${baseRef}...${headRef}`, '--', ...paths], cwd)
  return r.code === 0 ? r.stdout.split('\n').filter(Boolean).length : 0
}

/** The repo's git dir, read from `.git` without spawning git when possible. @param {string} root */
export function gitDir(root) {
  const dotgit = join(root, '.git')
  try {
    if (statSync(dotgit).isDirectory()) return dotgit
    const m = readFileSync(dotgit, 'utf8').match(/^gitdir:\s*(.+)$/m)
    if (m) return isAbsolute(m[1].trim()) ? m[1].trim() : resolve(root, m[1].trim())
  } catch {}
  return value(git(['rev-parse', '--absolute-git-dir'], root, { timeout: 5000 }))
}

/** The common git dir (shared by all worktrees), where hooks/ lives. @param {string} root */
export function commonDir(root) {
  const dir = gitDir(root)
  if (!dir) return ''
  try {
    const rel = readFileSync(join(dir, 'commondir'), 'utf8').trim()
    return rel ? resolve(dir, rel) : dir
  } catch { return dir }
}

/**
 * Web URL of a GitHub/GitLab-style remote ('' for local paths). @param {string} remote
 * @returns {string}
 */
export function webUrl(remote) {
  const s = String(remote || '').trim().replace(/\.git$/, '').replace(/\/+$/, '')
  let m = s.match(/^(?:ssh:\/\/)?[^@/\s]+@([^:/\s]+)(?::\d+)?[:/](.+)$/) // git@host:o/r, ssh://git@host/o/r
  if (m) return `https://${m[1]}/${m[2]}`
  m = s.match(/^https?:\/\/(?:[^@/\s]+@)?([^/\s]+)\/(.+)$/) // https://[user@]host/o/r
  if (m) return `https://${m[1]}/${m[2]}`
  return ''
}

/** Compare / new-PR URL for a pushed branch ('' when the host is unknown). @param {string} remote @param {string} base @param {string} branch */
export function compareUrl(remote, base, branch) {
  const web = webUrl(remote)
  if (!web) return ''
  if (/gitlab/i.test(web)) return `${web}/-/merge_requests/new?merge_request[source_branch]=${encodeURIComponent(branch)}&merge_request[target_branch]=${encodeURIComponent(base)}`
  return `${web}/compare/${base}...${branch}?expand=1`
}
