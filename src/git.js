// Helpers over `git` and `gh` for promote, prune, hooks and status, plus the shared "change .agentlore/ on a branch and
// open a PR" machinery (withTempWorktree). Every function returns a value or an exit code; nothing throws for
// expected failures, and nothing here touches the user's working tree, index or current branch.
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs'
import { devNull } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { compile, renderBlock } from './compile.js'
import { loadConfig } from './config.js'
import { decisionClashes, renumberDecisions } from './model.js'
import { stateDir } from './paths.js'
import { pidAlive, resolveInside, run, which } from './util.js'

/** Never prompt for credentials, never download LFS objects into a temporary worktree. */
const ENV = { GIT_TERMINAL_PROMPT: '0', GIT_LFS_SKIP_SMUDGE: '1', GIT_OPTIONAL_LOCKS: '0' }

/** `-c core.hooksPath=<nowhere>`: the user's git hooks (husky, lefthook, our own post-commit) never run for agentlore's git calls. */
export const NO_HOOKS = ['-c', `core.hooksPath=${devNull}`]

/**
 * Runs git with the user's hooks turned off (NO_HOOKS) for every command, so no post-checkout, post-merge,
 * reference-transaction or other hook runs in a temporary worktree or for a fetch. `git config` calls are left as they
 * are, so reading core.hooksPath still returns the user's value.
 * @param {string[]} args @param {string} cwd @param {{ timeout?: number, env?: Record<string, string>, input?: string }} [opts]
 * @returns {{ code: number, stdout: string, stderr: string }}
 */
export function git(args, cwd, opts = {}) {
  const full = args[0] === 'config' ? args : [...NO_HOOKS, ...args]
  return run('git', full, { cwd, timeout: opts.timeout ?? 60_000, env: { ...ENV, ...(opts.env || {}) }, input: opts.input })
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

/**
 * The content of `path` (relative to the repo root) at `ref`, or null when it is not there. A symlink gives its target
 * path, as git stores it.
 * @param {string} cwd @param {string} ref @param {string} path @returns {string | null}
 */
export function showFile(cwd, ref, path) {
  const r = git(['cat-file', 'blob', `${ref}:${path}`], cwd, { timeout: 10_000 })
  return r.code === 0 ? r.stdout : null
}

/** True when commit `a` is contained in `b` (merged into it). @param {string} cwd @param {string} a @param {string} b */
export const isAncestor = (cwd, a, b) => git(['merge-base', '--is-ancestor', a, b], cwd, { timeout: 10_000 }).code === 0

/** Adds a detached worktree at `startPoint` (no local branch is created; no checkout hooks run). @param {string} root @param {string} dir @param {string} startPoint */
export const worktreeAdd = (root, dir, startPoint) =>
  git(['worktree', 'add', '--detach', '--quiet', dir, startPoint], root, { timeout: 300_000 })

/**
 * Removes the `.git/worktrees/<name>` entries of agentlore's own temporary worktrees (`<state dir>/wt-*`) whose
 * directory is gone: a `git worktree prune` limited to agentlore's worktrees, so a user's worktree on an unmounted
 * drive is never pruned.
 * @param {string} root @returns {number} entries removed
 */
export function pruneOwnWorktrees(root) {
  const common = commonDir(root)
  if (!common) return 0
  const admin = join(common, 'worktrees')
  let names = []
  try { names = readdirSync(admin) } catch { return 0 }
  const sdir = stateDir(root)
  const bases = new Set([resolve(sdir)])
  try { bases.add(realpathSync(sdir)) } catch {}
  let removed = 0
  for (const name of names) {
    let gitdir = ''
    try { gitdir = readFileSync(join(admin, name, 'gitdir'), 'utf8').trim() } catch { continue }
    const wt = dirname(gitdir) // gitdir is <worktree>/.git
    if (!basename(wt).startsWith('wt-') || !bases.has(dirname(wt)) || existsSync(wt)) continue
    try { rmSync(join(admin, name), { recursive: true, force: true }); removed++ } catch {}
  }
  return removed
}

/** Removes a worktree and its directory, even when it is dirty or half-created. @param {string} root @param {string} dir @returns {number} */
export function worktreeRemove(root, dir) {
  git(['worktree', 'remove', '--force', '--force', dir], root, { timeout: 60_000 })
  if (existsSync(dir)) { try { rmSync(dir, { recursive: true, force: true }) } catch {} }
  pruneOwnWorktrees(root)
  return existsSync(dir) ? 1 : 0
}

/** Temporary worktrees this process is using: directory -> repo root. @type {Map<string, string>} */
const active = new Map()

/** Removes every temporary worktree this process still has (SIGTERM, SIGHUP, the background watchdog). */
export function removeActiveWorktrees() {
  for (const [dir, root] of [...active]) { try { worktreeRemove(root, dir) } catch {} active.delete(dir) }
}

/**
 * Removes temporary worktrees left behind by runs that died (SIGKILL, a crash, a reboot): `wt-<ts>-<pid>` directories
 * whose process is gone or that are older than 15 minutes, then their stale `.git/worktrees` entries.
 * Worktrees of a live run (a concurrent `prune --pr`) are kept.
 * @param {string} root @returns {number} worktrees removed
 */
export function sweepWorktrees(root) {
  const sdir = stateDir(root)
  let names = []
  try { names = readdirSync(sdir) } catch {}
  let removed = 0
  for (const f of names) {
    if (!f.startsWith('wt-')) continue
    const dir = join(sdir, f)
    if (active.has(dir)) continue
    const m = f.match(/^wt-(\d+)-(\d+)$/)
    let born = m ? Number(m[1]) : 0
    if (!m) { try { born = statSync(dir).mtimeMs } catch {} }
    const live = m && Number(m[2]) !== process.pid && pidAlive(Number(m[2]))
    if (live && Date.now() - born < STALE_WORKTREE_MS) continue
    worktreeRemove(root, dir)
    removed++
  }
  pruneOwnWorktrees(root)
  return removed
}

/**
 * Why `dir` (a temporary worktree) must not be compiled or committed: a symlink anywhere under .agentlore/, or (with
 * `targets`, when compiling there) a generated target that is a symlink leaving the worktree. '' when it is fine.
 * @param {string} dir @param {{ targets?: boolean }} [opts]
 */
export function symlinkProblem(dir, opts = {}) {
  /** @param {string} rel @param {number} depth @returns {string} */
  const walk = (rel, depth) => {
    let st
    try { st = lstatSync(join(dir, rel)) } catch { return '' }
    if (st.isSymbolicLink()) return rel
    if (!st.isDirectory() || depth > 8) return ''
    for (const e of readdirSync(join(dir, rel))) { const hit = walk(join(rel, e), depth + 1); if (hit) return hit }
    return ''
  }
  const link = walk('.agentlore', 0)
  if (link) return `${link} is a symlink; symlinks under .agentlore/ are not allowed`
  if (opts.targets === false) return ''
  const targets = ['CLAUDE.md', 'AGENTS.md', '.github/copilot-instructions.md', '.cursor/rules/agentlore.mdc', '.windsurf/rules/agentlore.md']
  try { for (const f of readdirSync(join(dir, '.cursor', 'rules'))) if (/^agentlore.*\.mdc$/.test(f)) targets.push(`.cursor/rules/${f}`) } catch {}
  for (const rel of targets) {
    try { resolveInside(dir, join(dir, rel)) } catch (e) { return e instanceof Error ? e.message : String(e) }
  }
  return ''
}

/** `-c` options for commits: hooks off, a fallback identity, and (unattended) no signing prompts. @param {string} cwd @param {boolean} [sign] */
function commitOptions(cwd, sign = true) {
  const opts = [...NO_HOOKS]
  if (!configValue(cwd, 'user.name')) opts.push('-c', 'user.name=agentlore')
  if (!configValue(cwd, 'user.email')) opts.push('-c', 'user.email=agentlore@localhost')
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
      git(['checkout', '--theirs', '--', ...conflicted], cwd).code === 0 && // no post-checkout hook: git() adds NO_HOOKS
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

// --- gh -------------------------------------------------------------------------------------------------------------

/** The environment every gh call gets: no prompts, no update notices, no spinner or colour (status uses it too). */
export const GH_ENV = Object.freeze({ GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', GH_SPINNER_DISABLED: '1', NO_COLOR: '1' })

/** Runs gh without prompts. @param {string[]} args @param {string} cwd */
export const gh = (args, cwd) => run('gh', args, { cwd, timeout: 60_000, env: GH_ENV })

/** True when the gh CLI is on PATH. */
export const hasGh = () => Boolean(which('gh'))

/** @param {string} s */
const urlIn = (s) => (String(s).match(/https?:\/\/\S+/g) || []).pop() || ''

/** @param {string} s */
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** `<prefix><slug>-<YYYYMMDD-HHmm>` (UTC). @param {string} prefix @param {string} slug @param {Date} [at] */
export function newBranchName(prefix, slug, at = new Date()) {
  const s = at.toISOString()
  return `${prefix}${slug}-${s.slice(0, 4)}${s.slice(5, 7)}${s.slice(8, 10)}-${s.slice(11, 13)}${s.slice(14, 16)}`
}

/** True when `branch` is one of this author's agentlore branches, `<prefix><slug>-<YYYYMMDD-HHmm>`. @param {string} branch @param {string} prefix @param {string} slug */
export const isAuthorBranch = (branch, prefix, slug) =>
  new RegExp(`^${escapeRe(prefix)}${escapeRe(slug)}-\\d{8}-\\d{4}(-\\d+)?$`).test(String(branch ?? ''))

/**
 * The open PR of the gh user whose branch is `<prefix><slug>-<YYYYMMDD-HHmm>`, if any. `ok` is false when gh could
 * not answer (not logged in, offline), so "no open PR" and "unknown" can be told apart.
 * @param {string} root @param {string} prefix @param {string} slug @returns {{ ok: boolean, pr: OpenPr | null }}
 */
export function lookupOpenPr(root, prefix, slug) {
  const r = gh(['pr', 'list', '--state', 'open', '--author', '@me', '--json', 'number,url,headRefName', '--limit', '100'], root)
  if (r.code !== 0) return { ok: false, pr: null }
  let list
  try { list = JSON.parse(r.stdout) } catch { return { ok: false, pr: null } }
  const pr = (Array.isArray(list) ? list : []).find((p) => p && typeof p.headRefName === 'string' && isAuthorBranch(p.headRefName, prefix, slug) && p.url)
  return { ok: true, pr: pr ? { url: String(pr.url), branch: pr.headRefName } : null }
}

/** The open PR of the gh user whose branch is `<prefix><slug>-<YYYYMMDD-HHmm>`, if any. @param {string} root @param {string} prefix @param {string} slug */
export const findOpenPr = (root, prefix, slug) => lookupOpenPr(root, prefix, slug).pr

/** URL of the open PR whose head is `branch` ('' when none, or gh failed). @param {string} root @param {string} branch @returns {string} */
export function prForBranch(root, branch) {
  const r = gh(['pr', 'list', '--state', 'open', '--head', branch, '--json', 'url', '--limit', '1'], root)
  try { return r.code === 0 ? String(JSON.parse(r.stdout)[0]?.url || '') : '' } catch { return '' }
}

/**
 * `gh pr create`. Labels are created first (`gh label create --force`, failure ignored) because `--label` fails on a
 * missing label; if the create still fails it is retried once without labels, and once more without `--draft` when the
 * repository does not support draft PRs.
 * @param {string} root @param {{ branch: string, base: string, title: string, body: string, draft: boolean, labels: string[] }} o
 * @returns {{ url: string, error: string }}
 */
export function createPr(root, o) {
  for (const l of o.labels) gh(['label', 'create', l, '--color', '5319e7', '--description', 'Shared agent context from agentlore', '--force'], root)
  const core = ['pr', 'create', '--head', o.branch, '--base', o.base, '--title', o.title, '--body', o.body]
  const draft = o.draft ? ['--draft'] : []
  const attempts = [[...core, ...draft, ...o.labels.flatMap((l) => ['--label', l])]]
  if (o.labels.length) attempts.push([...core, ...draft])
  let error = ''
  for (let n = 0; n < attempts.length; n++) {
    if (n > 0) { const existing = prForBranch(root, o.branch); if (existing) return { url: existing, error: '' } }
    const r = gh(attempts[n], root)
    const url = urlIn(r.stdout)
    if (r.code === 0 && url) return { url, error: '' }
    error = firstLine(r.stderr) || `gh exited ${r.code}`
    if (r.code === 127 || /auth|logged in|login/i.test(error)) break
    if (n === attempts.length - 1 && draft.length && /draft/i.test(error)) attempts.push(core)
  }
  return { url: '', error }
}

/**
 * @typedef {{ url: string, branch: string }} OpenPr
 * @typedef {{ status: 'created'|'updated'|'pushed', prUrl: string, compareUrl: string, error: string }} PrResult
 */

/**
 * Updates an open PR (new title, optionally a rewritten body and a comment) or opens a new one; without a working gh,
 * returns the compare URL of the already pushed branch.
 * @param {string} root
 * @param {{ open: OpenPr | null, branch: string, base: string, remote: string, title: string, body: string, comment?: string,
 *   updateBody?: (body: string) => string, draft: boolean, labels: string[], gh: boolean }} o
 * @returns {PrResult}
 */
export function openOrUpdatePr(root, o) {
  let open = o.open
  // An open branch without a known PR (another run pushed it first): update its PR if it has one, else open one.
  if (open && !open.url) { const url = o.gh ? prForBranch(root, open.branch) : ''; open = url ? { ...open, url } : null }
  if (open) {
    const edit = ['pr', 'edit', open.url, '--title', o.title]
    if (o.updateBody) {
      const view = gh(['pr', 'view', open.url, '--json', 'body'], root)
      let body = null
      try { if (view.code === 0) body = String(JSON.parse(view.stdout).body ?? '') } catch {}
      if (body !== null) { const next = o.updateBody(body); if (next !== body) edit.push('--body', next) }
    }
    gh(edit, root)
    if (o.comment) gh(['pr', 'comment', open.url, '--body', o.comment], root)
    return { status: 'updated', prUrl: open.url, compareUrl: '', error: '' }
  }
  let error = ''
  if (o.gh) {
    const pr = createPr(root, { branch: o.branch, base: o.base, title: o.title, body: o.body, draft: o.draft, labels: o.labels })
    if (pr.url) return { status: 'created', prUrl: pr.url, compareUrl: '', error: '' }
    error = `gh pr create failed: ${pr.error}`
  }
  return { status: 'pushed', prUrl: '', compareUrl: compareUrl(o.remote, o.base, o.branch), error }
}

// --- the temporary worktree -------------------------------------------------------------------------------------

/** Files compile generates: safe to take from base and regenerate when a merge conflicts on them. @param {string} path */
export const isGenerated = (path) =>
  /^(CLAUDE\.md|AGENTS\.md|\.github\/copilot-instructions\.md|\.cursor\/rules\/agentlore[^/]*\.mdc|\.windsurf\/rules\/agentlore\.md)$/.test(path)

/** A worktree older than this is a leftover from a run that died (background runs stop after 9 minutes). */
const STALE_WORKTREE_MS = 15 * 60_000

/**
 * @typedef {{ remote: string, base: string, start: string, open: OpenPr | null, error: string }} Prepared
 */

/**
 * Fetches origin/<base> (config `promote.base`, falling back to origin/HEAD) and, when `open` is given, that PR's branch.
 * `start` is the commit a worktree should start from. Without a remote, it is the local base branch (or HEAD).
 * @param {string} root @param {any} config @param {OpenPr | null} [open]
 * @returns {Prepared}
 */
export function fetchBase(root, config, open = null) {
  const remote = originUrl(root)
  let base = defaultBranch(root, config)
  if (!remote) return { remote, base, start: revParse(root, `refs/heads/${base}`) ? `refs/heads/${base}` : 'HEAD', open: null, error: '' }
  const f = fetchBranch(root, base)
  if (f.code !== 0) {
    const head = remoteHead(root)
    if (head && head !== base && fetchBranch(root, head).code === 0) base = head
    else return { remote, base, start: '', open: null, error: `could not fetch origin/${base}: ${firstLine(f.stderr)}` }
  }
  if (open && fetchBranch(root, open.branch).code === 0) return { remote, base, start: `refs/remotes/origin/${open.branch}`, open, error: '' }
  return { remote, base, start: `refs/remotes/origin/${base}`, open: null, error: '' }
}

/**
 * @typedef {{ message: string, title: string | ((wt: string, base: string) => string), body: string, comment?: string,
 *   updateBody?: (body: string) => string }} Change
 * @typedef {{ status: 'error'|'none'|'created'|'updated'|'pushed'|'local', base: string, branch: string, prUrl: string,
 *   compareUrl: string, reused: boolean, error: string, retryBranch?: string }} WorktreeResult
 */

/**
 * Changes `.agentlore/` on a branch and opens or updates a PR, without touching the user's checkout:
 * fetch the base, add a detached worktree under the state dir (at the open PR's branch merged with base, or at base),
 * run `fn(wt)`, commit `.agentlore/` only, push to `branchName` (or the open PR's branch), then `openOrUpdatePr`.
 * The generated instruction files (CLAUDE.md, AGENTS.md...) are never part of these PRs, so two developers' PRs never
 * conflict on them and a reviewer's edit to `.agentlore/` never makes them stale; `regeneratePr` (`compile --pr`, the
 * CI job after a merge) updates them in one separate PR.
 * `fn` returns the commit message and PR texts, or null to stop without committing. Without an origin remote the
 * commit goes to a local branch `branchName`. The worktree is removed in every case (also on SIGTERM, SIGHUP and the
 * background watchdog, through `removeActiveWorktrees`; after a SIGKILL the next run's `sweepWorktrees` removes it).
 * Symlinks under .agentlore/ stop it before anything is committed.
 * When the push to a new `branchName` is rejected (another run of this author pushed it first), nothing else is
 * pushed: the result is an error with `retryBranch` set, so the caller can fetch that branch and append to it.
 * @param {string} root @param {any} config @param {string} branchName
 * @param {(wt: string, info: { base: string, open: OpenPr | null, remote: string }) => Promise<Change | null> | Change | null} fn
 * @param {{ prepared?: Prepared, open?: OpenPr | null, sign?: boolean, draft?: boolean, labels?: string[], gh?: boolean }} [opts]
 * @returns {Promise<WorktreeResult>}
 */
export async function withTempWorktree(root, config, branchName, fn, opts = {}) {
  /** @type {WorktreeResult} */
  const res = { status: 'error', base: '', branch: '', prUrl: '', compareUrl: '', reused: false, error: '' }
  const prepared = opts.prepared || fetchBase(root, config, opts.open || null)
  if (prepared.error) return { ...res, error: prepared.error }
  const { remote, base, start, open } = prepared
  res.base = base
  if (!fileExistsAt(root, start, '.agentlore/config.json')) {
    return { ...res, error: `agentlore is not set up on ${remote ? 'origin/' : ''}${base} yet: commit .agentlore/ and push it first` }
  }
  const sign = opts.sign !== false
  try { sweepWorktrees(root) } catch {}
  const wt = join(stateDir(root), `wt-${Date.now()}-${process.pid}`)
  active.set(wt, root)
  try {
    const added = worktreeAdd(root, wt, start)
    if (added.code !== 0) return { ...res, error: `git worktree add failed: ${firstLine(added.stderr)}` }
    // An open PR is first brought up to date with base, so it is judged against the current rules (a branch from an
    // older agentlore that still holds generated files takes base's side of them); any other conflict is left for the
    // reviewer.
    if (open) mergeInto(wt, `refs/remotes/origin/${base}`, isGenerated, `agentlore: merge ${base}`, { sign })
    let bad = symlinkProblem(wt, { targets: false })
    if (bad) return { ...res, error: `refusing to commit: ${bad}` }
    const change = await fn(wt, { base, open, remote })
    if (!change) return { ...res, status: 'none' }
    bad = symlinkProblem(wt, { targets: false })
    if (bad) return { ...res, error: `refusing to commit: ${bad}` }
    // Only .agentlore/: whatever `fn` compiled in the worktree (prune does) is dropped with it.
    const c = commit(wt, ['.agentlore'], change.message, { sign })
    if (c.code === 1) return { ...res, status: 'none' }
    if (c.code !== 0) return { ...res, error: `git commit failed: ${firstLine(c.stderr)}` }
    if (!remote) {
      const b = createBranch(root, branchName, revParse(wt, 'HEAD'))
      if (b.code !== 0) return { ...res, error: `git branch failed: ${firstLine(b.stderr)}` }
      return { ...res, status: 'local', branch: branchName }
    }
    const branch = open ? open.branch : branchName
    const p = push(wt, branch)
    // Never fall back to a second branch name: that opened duplicate PRs with the same learnings.
    if (p.code !== 0) return { ...res, error: `git push failed: ${firstLine(p.stderr)}`, ...(open ? {} : { retryBranch: branch }) }
    const pr = openOrUpdatePr(root, {
      open, branch, base, remote, title: typeof change.title === 'function' ? change.title(wt, base) : change.title,
      body: change.body, comment: change.comment, updateBody: change.updateBody,
      draft: opts.draft !== false, labels: opts.labels || [], gh: opts.gh ?? hasGh(),
    })
    return { ...res, ...pr, branch, reused: pr.status === 'updated' || Boolean(open) }
  } finally {
    worktreeRemove(root, wt)
    active.delete(wt)
  }
}

// --- the generated files, after a merge ------------------------------------------------------------------------------

/**
 * @typedef {import('./model.js').Renumbered} Renumbered
 * @typedef {{ status: 'error'|'current'|'closed'|'unchanged'|'created'|'updated'|'pushed', base: string, branch: string,
 *   files: string[], renumbered: Renumbered[], prUrl: string, compareUrl: string, error: string }} RegenerateResult
 * @typedef {{ files: string[], renumbered: Renumbered[], rules: number, decisions: number, lines: number }} Regenerated
 */

/**
 * Fetches one branch of origin; in a shallow clone (a CI checkout) only its tip, so the fetch stays small.
 * @param {string} root @param {string} branch
 */
function fetchTip(root, branch) {
  const shallow = value(git(['rev-parse', '--is-shallow-repository'], root, { timeout: 5000 })) === 'true'
  return git(['fetch', '--quiet', '--no-tags', '--no-recurse-submodules', ...(shallow ? ['--depth=1'] : []), 'origin',
    `+refs/heads/${branch}:refs/remotes/origin/${branch}`], root, { timeout: 120_000 })
}

/**
 * In a shallow clone (a CI checkout), fetches `by` more commits of origin/<branch>'s history, so `arrivals` can see
 * when decisions reached it. True when it fetched; false in a full clone or when the fetch failed.
 * @param {string} root @param {string} branch @param {number} [by]
 */
export function deepen(root, branch, by = 100) {
  if (value(git(['rev-parse', '--is-shallow-repository'], root, { timeout: 5000 })) !== 'true') return false
  return git(['fetch', '--quiet', '--no-tags', '--no-recurse-submodules', `--deepen=${by}`, 'origin',
    `+refs/heads/${branch}:refs/remotes/origin/${branch}`], root, { timeout: 120_000 }).code === 0
}

/**
 * For each path (relative to the repo root), how many first-parent commits back from HEAD of `cwd` it arrived: 0 when
 * HEAD added it, 1 when its first parent did, ...; -1 when HEAD does not have it; Infinity when every commit of the
 * history at hand (at most `max`) has it. Two git processes whatever the history: rev-list, then one
 * `cat-file --batch-check` asking for every path at every commit.
 * @param {string} cwd @param {string[]} paths @param {number} [max]
 * @returns {Map<string, number>}
 */
export function arrivals(cwd, paths, max = 10_000) {
  const out = new Map(paths.map((p) => [p, Infinity]))
  const asked = paths.filter((p) => p && !/[\r\n]/.test(p)) // a line break would split a cat-file request
  const commits = value(git(['rev-list', '--first-parent', `--max-count=${max}`, 'HEAD'], cwd)).split('\n').filter(Boolean)
  if (!commits.length || !asked.length) return out
  const input = commits.flatMap((c) => asked.map((p) => `${c}:${p.split(sep).join('/')}\n`)).join('')
  const r = git(['cat-file', '--batch-check'], cwd, { input, timeout: 60_000 })
  if (r.code !== 0) return out
  const lines = r.stdout.split('\n') // one answer per request, in order: "<sha> blob <size>" or "<request> missing"
  asked.forEach((p, j) => {
    const i = commits.findIndex((_, k) => (lines[k * asked.length + j] || '').endsWith(' missing'))
    if (i !== -1) out.set(p, i - 1)
  })
  return out
}

/**
 * Two pull requests open at the same time can each add the next decision number, and both merge cleanly. Renumbers
 * every decision that shares its number with one that reached HEAD of `dir` earlier (first-parent history). While the
 * history at hand cannot tell (two decisions of a group in every commit of it) and the clone is shallow, `root` fetches
 * more of `branch`'s history: 100 commits, then 1,000, then 10,000. What history cannot tell is decided by the date,
 * then the file name, and marked `tie`. Returns what it renamed.
 * @param {string} root @param {string} dir @param {string} branch
 */
export function renumberClashes(root, dir, branch) {
  const groups = decisionClashes(dir)
  if (!groups.length) return []
  const paths = groups.flat().map((d) => d.rel)
  /** @param {Map<string, number>} ago */
  const unsure = (ago) => groups.some((g) => g.filter((d) => (ago.get(d.rel) ?? Infinity) === Infinity).length > 1)
  let ago = arrivals(dir, paths)
  for (const by of [100, 1000, 10_000]) {
    if (!unsure(ago) || !deepen(root, branch, by)) break
    ago = arrivals(dir, paths)
  }
  return renumberDecisions(dir, groups, (rel) => ago.get(rel) ?? Infinity)
}

/**
 * Keeps ONE pull request with the regenerated instruction files (what `compile --pr` and the CI job after a merge run):
 * compiles origin/<base> in a temporary worktree; when a generated file is out of date, commits only those files on
 * `branch`, always rebuilt from the current base and pushed with --force-with-lease (so it never conflicts), and opens
 * or updates the PR for it. Decisions that share a number are renumbered first (renumberClashes), and the renamed files
 * go into the same commit. When base is up to date, an open PR for `branch` is closed. The user's checkout is never
 * touched. Without gh (or when it fails) the branch is still pushed and the compare URL returned.
 * @param {string} root @param {any} config
 * @param {{ branch: string, message: string, title: string, body: (r: Regenerated) => string, closeComment: string,
 *   labels?: string[], gh?: boolean, sign?: boolean }} o
 * @returns {Promise<RegenerateResult>}
 */
export async function regeneratePr(root, config, o) {
  /** @type {RegenerateResult} */
  const res = { status: 'error', base: '', branch: o.branch, files: [], renumbered: [], prUrl: '', compareUrl: '', error: '' }
  if (!originUrl(root)) return { ...res, error: 'no origin remote; run agentlore compile and commit the result instead' }
  const prepared = fetchBase(root, config)
  if (prepared.error) return { ...res, error: prepared.error }
  const { remote, base, start } = prepared
  res.base = base
  if (!fileExistsAt(root, start, '.agentlore/config.json')) return { ...res, error: `agentlore is not set up on origin/${base} yet` }
  const useGh = o.gh ?? hasGh()
  const pushed = fetchTip(root, o.branch).code === 0 ? revParse(root, `refs/remotes/origin/${o.branch}`) : ''
  const open = useGh ? prForBranch(root, o.branch) : ''

  try { sweepWorktrees(root) } catch {}
  const wt = join(stateDir(root), `wt-${Date.now()}-${process.pid}`)
  active.set(wt, root)
  try {
    const added = worktreeAdd(root, wt, start)
    if (added.code !== 0) return { ...res, error: `git worktree add failed: ${firstLine(added.stderr)}` }
    const bad = symlinkProblem(wt)
    if (bad) return { ...res, error: `refusing to compile: ${bad}` }
    const cfg = loadConfig(wt)
    let compiled
    try {
      res.renumbered = renumberClashes(root, wt, base)
      compiled = compile(wt, cfg)
    } catch (e) { return { ...res, error: e instanceof Error ? e.message : String(e) } }
    if (!compiled.written.length && !res.renumbered.length) {
      if (!open) return { ...res, status: 'current' }
      gh(['pr', 'close', open, '--comment', o.closeComment, '--delete-branch'], root)
      return { ...res, status: 'closed', prUrl: open }
    }
    res.files = compiled.written
    const renamed = res.renumbered.flatMap((r) => [r.from, r.to])
    const message = res.renumbered.length
      ? `${o.message}; renumber ${res.renumbered.map((r) => `${basename(r.from)} to ${r.newId}`).join(', ')}`
      : o.message
    const c = commit(wt, [...compiled.written, ...renamed], message, { sign: o.sign !== false })
    if (c.code !== 0) return { ...res, error: `git commit failed: ${firstLine(c.stderr)}` }
    const tree = value(git(['rev-parse', 'HEAD^{tree}'], wt))
    const same = Boolean(pushed && tree && value(git(['rev-parse', `${pushed}^{tree}`], wt)) === tree)
    if (same && open) return { ...res, status: 'unchanged', prUrl: open }
    if (!same) {
      // The branch holds nothing but generated files, so it is replaced, not merged; the lease refuses to overwrite a
      // push this run has not seen (another run, or someone pushing to the branch meanwhile).
      const p = git(['push', '--quiet', '--no-verify', `--force-with-lease=refs/heads/${o.branch}:${pushed}`, 'origin',
        `HEAD:refs/heads/${o.branch}`], wt, { timeout: 120_000 })
      if (p.code !== 0) return { ...res, error: `git push failed: ${firstLine(p.stderr)}` }
    }
    const block = renderBlock(wt, cfg)
    const body = o.body({ files: res.files, renumbered: res.renumbered, rules: block.rules, decisions: block.decisions, lines: block.lines })
    if (open) {
      gh(['pr', 'edit', open, '--title', o.title, '--body', body], root)
      return { ...res, status: 'updated', prUrl: open }
    }
    const compare = compareUrl(remote, base, o.branch)
    if (!useGh) return { ...res, status: 'pushed', compareUrl: compare }
    const pr = createPr(root, { branch: o.branch, base, title: o.title, body, draft: false, labels: o.labels || [] })
    if (pr.url) return { ...res, status: 'created', prUrl: pr.url }
    return { ...res, status: 'pushed', compareUrl: compare, error: `gh pr create failed: ${pr.error}` }
  } finally {
    worktreeRemove(root, wt)
    active.delete(wt)
  }
}
