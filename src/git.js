// Helpers over `git` and `gh` for promote, prune, hooks and status, plus the shared "change .agentlore/ on a branch and
// open a PR" machinery (withTempWorktree). Every function returns a value or an exit code; nothing throws for
// expected failures, and nothing here touches the user's working tree, index or current branch.
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs'
import { devNull } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { compile } from './compile.js'
import { loadConfig } from './config.js'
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
 * @param {string[]} args @param {string} cwd @param {{ timeout?: number, env?: Record<string, string> }} [opts]
 * @returns {{ code: number, stdout: string, stderr: string }}
 */
export function git(args, cwd, opts = {}) {
  const full = args[0] === 'config' ? args : [...NO_HOOKS, ...args]
  return run('git', full, { cwd, timeout: opts.timeout ?? 60_000, env: { ...ENV, ...(opts.env || {}) } })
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
 * Why `dir` (a temporary worktree) must not be compiled or committed: a symlink anywhere under .agentlore/, or a
 * generated target that is a symlink leaving the worktree. '' when it is fine.
 * @param {string} dir
 */
export function symlinkProblem(dir) {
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

const GH_ENV = { GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', GH_SPINNER_DISABLED: '1', NO_COLOR: '1' }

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

/**
 * The open PR of the gh user whose branch is `<prefix><slug>-<YYYYMMDD-HHmm>`, if any.
 * @param {string} root @param {string} prefix @param {string} slug @returns {{ url: string, branch: string } | null}
 */
export function findOpenPr(root, prefix, slug) {
  const r = gh(['pr', 'list', '--state', 'open', '--author', '@me', '--json', 'number,url,headRefName', '--limit', '100'], root)
  if (r.code !== 0) return null
  let list
  try { list = JSON.parse(r.stdout) } catch { return null }
  const re = new RegExp(`^${escapeRe(prefix)}${escapeRe(slug)}-\\d{8}-\\d{4}(-\\d+)?$`)
  const pr = (Array.isArray(list) ? list : []).find((p) => p && typeof p.headRefName === 'string' && re.test(p.headRefName) && p.url)
  return pr ? { url: String(pr.url), branch: pr.headRefName } : null
}

/** @param {string} root @param {string} branch @returns {string} */
function prForBranch(root, branch) {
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
 * run `fn(wt)`, compile, commit, push to `branchName` (or the open PR's branch), then `openOrUpdatePr`.
 * `fn` returns the commit message and PR texts, or null to stop without committing. Without an origin remote the
 * commit goes to a local branch `branchName`. The worktree is removed in every case (also on SIGTERM, SIGHUP and the
 * background watchdog, through `removeActiveWorktrees`; after a SIGKILL the next run's `sweepWorktrees` removes it).
 * Symlinks under .agentlore/, or generated targets linking out of the worktree, stop it before anything is committed.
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
    // An open PR is first brought up to date with base, so another merged agentlore PR does not leave its generated
    // blocks conflicting; any conflict outside generated files is left for the reviewer.
    if (open) mergeInto(wt, `refs/remotes/origin/${base}`, isGenerated, `agentlore: merge ${base}`, { sign })
    let bad = symlinkProblem(wt)
    if (bad) return { ...res, error: `refusing to commit: ${bad}` }
    const change = await fn(wt, { base, open, remote })
    if (!change) return { ...res, status: 'none' }
    const compiled = compile(wt, loadConfig(wt))
    bad = symlinkProblem(wt)
    if (bad) return { ...res, error: `refusing to commit: ${bad}` }
    const c = commit(wt, ['.agentlore', ...compiled.written], change.message, { sign })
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
    return { ...res, ...pr, branch, reused: pr.status === 'updated' }
  } finally {
    worktreeRemove(root, wt)
    active.delete(wt)
  }
}
