// Fixtures for the promote and hook tests: an isolated HOME/git config, a fake `gh`, and a repo with a bare origin.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { compile } from '../src/compile.js'
import { loadConfig } from '../src/config.js'
import { fingerprint } from '../src/util.js'

export const BIN = fileURLToPath(new URL('../bin/agentlore.js', import.meta.url))

// Records each call to $FAKE_GH_LOG; `pr create` stores the PR in $FAKE_GH_STATE and prints its URL; `pr list` prints them.
const FAKE_GH = `#!NODE
const fs = require('fs')
const args = process.argv.slice(2)
fs.appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify(args) + '\\n')
const file = process.env.FAKE_GH_STATE
const prs = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : []
const val = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined }
if (args[0] === 'pr' && (args[1] === 'create' || args[1] === 'list') && process.env.FAKE_GH_FAIL) {
  process.stderr.write('HTTP 401: Bad credentials\\n'); process.exit(1)
}
if (args[0] === 'pr' && args[1] === 'create' && process.env.FAKE_GH_NO_LABEL && args.includes('--label')) {
  process.stderr.write("could not add label: 'agentlore' not found\\n"); process.exit(1)
}
if (args[0] === 'pr' && args[1] === 'create' && process.env.FAKE_GH_NO_ACTIONS_PR) {
  process.stderr.write('pull request create failed: GraphQL: GitHub Actions is not permitted to create or approve pull requests (createPullRequest)\\n'); process.exit(1)
}
if (args[0] === 'pr' && args[1] === 'create') {
  const pr = { number: prs.length + 1, url: 'https://github.com/acme/app/pull/' + (prs.length + 1), headRefName: val('--head'), baseRefName: val('--base'), title: val('--title'), body: val('--body'), draft: args.includes('--draft'), state: 'open' }
  prs.push(pr)
  fs.writeFileSync(file, JSON.stringify(prs))
  process.stdout.write(pr.url + '\\n')
} else if (args[0] === 'pr' && args[1] === 'list') {
  const head = val('--head')
  const open = val('--state') === 'open'
  process.stdout.write(JSON.stringify(prs.filter((p) => (!head || p.headRefName === head) && (!open || p.state !== 'closed')).map(({ number, url, headRefName }) => ({ number, url, headRefName }))) + '\\n')
} else if (args[0] === 'pr' && args[1] === 'close') {
  const pr = prs.find((p) => p.url === args[2])
  if (!pr) process.exit(1)
  pr.state = 'closed'
  pr.closeComment = val('--comment')
  fs.writeFileSync(file, JSON.stringify(prs))
} else if (args[0] === 'pr' && args[1] === 'view') {
  const pr = prs.find((p) => p.url === args[2])
  if (!pr) process.exit(1)
  process.stdout.write(JSON.stringify({ body: pr.body }) + '\\n')
} else if (args[0] === 'pr' && args[1] === 'edit') {
  const pr = prs.find((p) => p.url === args[2])
  if (!pr) process.exit(1)
  if (val('--title') !== undefined) pr.title = val('--title')
  if (val('--body') !== undefined) pr.body = val('--body')
  fs.writeFileSync(file, JSON.stringify(prs))
} else if (args[0] === 'auth' && args[1] === 'status') {
  // $FAKE_GH_AUTH: unset = logged in (the output holds a token, which must never be printed), 'none' = logged out,
  // 'offline' = GitHub unreachable.
  if (process.env.FAKE_GH_AUTH === 'none') { process.stderr.write('You are not logged into any GitHub hosts. To log in, run: gh auth login\\n'); process.exit(1) }
  if (process.env.FAKE_GH_AUTH === 'offline') { process.stderr.write('X Timeout trying to log in to github.com account alice (keyring)\\n'); process.exit(1) }
  process.stdout.write('github.com\\n  Logged in to github.com account alice (keyring)\\n  - Token: gho_fakeDoctorToken0123456789abcdef\\n')
} else if (args[0] === 'api' && /\\/actions\\/permissions\\/workflow$/.test(args[args.length - 1])) {
  // $FAKE_GH_ACTIONS_PR: 'on' or 'off' (can_approve_pull_request_reviews), 'forbidden' (no admin rights); unset = no answer.
  const mode = process.env.FAKE_GH_ACTIONS_PR
  if (mode === 'on' || mode === 'off') process.stdout.write(JSON.stringify({ default_workflow_permissions: 'read', can_approve_pull_request_reviews: mode === 'on' }) + '\\n')
  else if (mode === 'forbidden') { process.stdout.write('{"message":"Must have admin rights to Repository.","status":"403"}'); process.stderr.write('gh: Must have admin rights to Repository. (HTTP 403)\\n'); process.exit(1) }
} else if (args[0] === 'secret' && args[1] === 'list') {
  // $FAKE_GH_SECRETS: comma-separated names (gh prints NAME<tab>UPDATED, never values), or 'forbidden'; unset = none.
  const names = process.env.FAKE_GH_SECRETS || ''
  if (names === 'forbidden') { process.stderr.write('failed to get secrets: HTTP 403: Resource not accessible by integration\\n'); process.exit(1) }
  for (const n of names.split(',').filter(Boolean)) process.stdout.write(n + '\\t2026-12-01T10:00:00Z\\n')
} else if (args[0] === 'api' && /\\/actions\\/organization-secrets/.test(args[args.length - 1])) {
  // $FAKE_GH_ORG_SECRETS: comma-separated names of organization secrets shared with the repo; unset = not an organization (404).
  const names = process.env.FAKE_GH_ORG_SECRETS
  if (names === undefined) { process.stdout.write('{"message":"Not Found","status":"404"}'); process.stderr.write('gh: Not Found (HTTP 404)\\n'); process.exit(1) }
  const secrets = names.split(',').filter(Boolean).map((name) => ({ name, created_at: '2026-12-01T10:00:00Z', visibility: 'selected' }))
  process.stdout.write(JSON.stringify({ total_count: secrets.length, secrets }) + '\\n')
}
`

/** The PRs the fake gh created, with their current title and body. @param {{ FAKE_GH_STATE: string }} env @returns {Array<Record<string, any>>} */
export function ghPrs(env) {
  return existsSync(env.FAKE_GH_STATE) ? JSON.parse(readFileSync(env.FAKE_GH_STATE, 'utf8')) : []
}

/**
 * Points HOME, AGENTLORE_HOME, CLAUDE_CONFIG_DIR and GIT_CONFIG_GLOBAL at a fresh temp dir and puts a fake `gh` first on PATH.
 * Every test file runs in its own process, so changing process.env here is safe.
 * @param {string} name
 */
export function isolate(name) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), `agentlore-${name}-`)))
  const home = join(base, 'home')
  const bin = join(base, 'bin')
  mkdirSync(home)
  mkdirSync(bin)
  const gitconfig = join(base, 'gitconfig')
  writeFileSync(gitconfig, '[user]\n\tname = Alice Example\n\temail = alice@example.com\n[init]\n\tdefaultBranch = main\n[commit]\n\tgpgsign = false\n')
  writeFileSync(join(bin, 'gh'), FAKE_GH.replace('NODE', process.execPath), { mode: 0o755 })
  Object.assign(process.env, {
    HOME: home,
    AGENTLORE_HOME: join(base, 'agentlore-home'),
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
    GIT_CONFIG_GLOBAL: gitconfig,
    GIT_CONFIG_NOSYSTEM: '1',
    PATH: `${bin}:${process.env.PATH}`,
  })
  for (const k of ['AGENTLORE_BACKGROUND', 'CLAUDE_PROJECT_DIR', 'FAKE_GH_FAIL', 'FAKE_GH_NO_LABEL', 'FAKE_GH_NO_ACTIONS_PR', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE',
    'FAKE_GH_AUTH', 'FAKE_GH_ACTIONS_PR', 'FAKE_GH_SECRETS', 'FAKE_GH_ORG_SECRETS']) delete process.env[k]
  return { base }
}

/** Runs git and returns trimmed stdout; throws on failure. @param {string[]} args @param {string} cwd */
export function git(args, cwd) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' })
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`)
  return r.stdout.trim()
}

let n = 0
/**
 * A repo with .agentlore (one rule seen by bob, decision 0001), compiled targets, one commit, and optionally a bare origin
 * reachable as https://github.com/acme/app.git (via url.<bare>.insteadOf).
 * @param {string} base @param {{ remote?: boolean, config?: Record<string, any> }} [opts]
 */
export function makeRepo(base, opts = {}) {
  const dir = join(base, `case-${++n}`)
  const root = join(dir, 'app')
  mkdirSync(join(root, '.agentlore', 'rules'), { recursive: true })
  mkdirSync(join(root, '.agentlore', 'decisions'), { recursive: true })
  git(['init', '-q', '-b', 'main'], root)
  writeFileSync(join(root, '.agentlore', 'config.json'), JSON.stringify({ version: 1, targets: ['claude', 'agents'], ...(opts.config || {}) }, null, 2) + '\n')
  writeFileSync(join(root, '.agentlore', 'rules', 'use-pnpm.md'),
    '---\nid: use-pnpm\ntitle: Use pnpm, not npm\nstatus: approved\nscope: ["**"]\ncreated: 2026-11-01\nupdated: 2026-11-01\nseen: 1\nauthors: [bob]\norigin: claude-code memory\n---\nUse pnpm for every install and script.\n')
  writeFileSync(join(root, '.agentlore', 'decisions', '0001-payments-go-through-the-ledger-service.md'),
    '---\nid: "0001"\ntitle: Payments go through the ledger service\nstatus: accepted\ndate: 2026-11-01\nauthors: [bob]\n---\n## Context\nBalances drifted.\n\n## Decision\nAll balance writes go through services/ledger.\n\n## Consequences\nOne more hop.\n')
  writeFileSync(join(root, 'README.md'), '# app\n')
  compile(root, loadConfig(root))
  git(['add', '-A'], root)
  git(['commit', '-q', '-m', 'init'], root)
  const gh = { FAKE_GH_LOG: join(dir, 'gh.log'), FAKE_GH_STATE: join(dir, 'gh-prs.json') }
  let bare = ''
  if (opts.remote !== false) {
    bare = join(dir, 'origin.git')
    git(['init', '-q', '--bare', '-b', 'main', bare], dir)
    git(['remote', 'add', 'origin', 'https://github.com/acme/app.git'], root)
    git(['config', `url.${bare}.insteadOf`, 'https://github.com/acme/app.git'], root)
    git(['push', '-q', 'origin', 'main'], root)
  }
  return { dir, root, bare, env: gh }
}

/**
 * Runs the CLI in a child process. @param {string[]} args
 * @param {{ cwd: string, input?: string, env?: Record<string, string> }} opts
 */
export function cli(args, opts) {
  const t = Date.now()
  const r = spawnSync(process.execPath, [BIN, ...args], {
    cwd: opts.cwd, input: opts.input ?? '', encoding: 'utf8', env: { ...process.env, ...(opts.env || {}) },
  })
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, ms: Date.now() - t }
}

/** A rule candidate as capture writes it. @param {string} title @param {string} body @param {Record<string, any>} [extra] */
export function candidate(title, body, extra = {}) {
  return {
    fingerprint: fingerprint(title, body), kind: 'rule', title, body, scope: ['**'], author: 'Alice Example',
    origin: { tool: 'claude-code', source: 'memory' }, capturedAt: new Date().toISOString(), redactions: 0, ...extra,
  }
}

/** Calls recorded by the fake gh. @param {{ FAKE_GH_LOG: string }} env @returns {string[][]} */
export function ghCalls(env) {
  if (!existsSync(env.FAKE_GH_LOG)) return []
  return readFileSync(env.FAKE_GH_LOG, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
}

/** Branch names on the bare origin. @param {string} bare */
export const remoteBranches = (bare) => git(['for-each-ref', '--format=%(refname:short)', 'refs/heads/'], bare).split('\n').filter(Boolean)

/** Polls `fn` until it returns a truthy value or `ms` passes. @template T @param {() => T} fn @param {number} [ms] */
export async function waitFor(fn, ms = 10_000) {
  const end = Date.now() + ms
  for (;;) {
    const v = fn()
    if (v || Date.now() > end) return v
    await new Promise((r) => setTimeout(r, 50))
  }
}
