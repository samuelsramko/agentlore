// agentlore doctor: read-only checks of the setup, one line each (ok, warn or fail) with what is wrong and the exact
// fix. It looks for the problems that otherwise fail silently: hooks that are missing, turned off or broken, a pinned
// version that differs from this one, gh missing or logged out, and a repository where GitHub does not let the
// workflow's compile job open the pull request with the regenerated instruction files. It writes nothing in the
// repository. Its only network calls are gh calls (auth status and up to three reads of the GitHub API), each with a
// 5-second limit; the hook check runs this CLI's own `hook session-start --read-only` as a child, never npx.
import { spawnSync } from 'node:child_process'
import { accessSync, constants, existsSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { PACKAGE, version } from '../cli.js'
import { PRIVACY_FLAGS, TARGETS, privacyOptIn } from '../config.js'
import { GH_ENV, fileExistsAt, webUrl } from '../git.js'
import { loadState } from '../inbox.js'
import { claudeDir, configFile, tildify } from '../paths.js'
import { scrub } from '../scrub.js'
import { HOOK_EVENTS, OWN_HOOK, SETTINGS, hookPins, newer, parseInstalled } from '../settings.js'
import { readJson, which } from '../util.js'
import { workflowRegenerates } from './drift.js'
import { BIN } from './hook.js'
import { NON_GITHUB_HOST, WORKFLOW, hasLocalAgentlore } from './init.js'
import { pauseState } from './resume.js'
import { SKIP_HINTS, baseState, readLog, splitRunError } from './status.js'

/** @typedef {'ok'|'warn'|'fail'} Level */
/** @typedef {{ id: string, level: Level, message: string, fix: string | null }} Check */
/** @typedef {{ code: number, stdout: string, stderr: string, timedOut: boolean, ms: number }} Ran */

/** Each gh call and the hook run get this long. */
export const TIMEOUT_MS = 5000
/** A SessionStart hook slower than this holds up the start of every session (the hook aims for about 1.1 s). */
export const SLOW_HOOK_MS = 1500
const LOCAL_SETTINGS = '.claude/settings.local.json'
const LOCAL_BIN = 'node_modules/.bin/agentlore'
/** The repository (or organization) secret the workflow's compile job uses instead of the default token. */
const SECRET = 'AGENTLORE_TOKEN'
const INVALID = Symbol('invalid')
/** How each hook command shape runs agentlore. */
const SHAPES = /** @type {Record<string, string>} */ ({ npx: 'run through npx', local: `run ${LOCAL_BIN} first, npx as the fallback`, custom: 'a custom command' })

/** @param {any} v @returns {v is Record<string, any>} */
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
/** A command line that works with or without a local install. @param {string} command */
const npx = (command) => `npx ${PACKAGE} ${command}`
/** @param {unknown} v */
const major = (v) => parseInt(String(v).replace(/^v/, ''), 10) || 0
/** @param {unknown} iso */
const when = (iso) => (iso ? String(iso).slice(0, 16).replace('T', ' ') + ' UTC' : 'never')
/** The first line of a logged message, scrubbed and short. @param {unknown} s */
const clean = (s) => scrub(String(s ?? '').split('\n')[0]).text.slice(0, 200)

/** @param {string} id @param {string} message @returns {Check} */
const ok = (id, message) => ({ id, level: 'ok', message, fix: null })
/** @param {string} id @param {string} message @param {string} fix @returns {Check} */
const warn = (id, message, fix) => ({ id, level: 'warn', message, fix })
/** @param {string} id @param {string} message @param {string} fix @returns {Check} */
const fail = (id, message, fix) => ({ id, level: 'fail', message, fix })

/**
 * Runs a command without a shell, with stdin closed (or `input`) and a TIMEOUT_MS limit. Never throws.
 * @param {string} cmd @param {string[]} args @param {{ cwd?: string, input?: string, env?: NodeJS.ProcessEnv }} [opts]
 * @returns {Ran}
 */
function exec(cmd, args, opts = {}) {
  const t = Date.now()
  const r = spawnSync(cmd, args, {
    cwd: opts.cwd, input: opts.input ?? '', timeout: TIMEOUT_MS, encoding: 'utf8', env: opts.env ?? process.env, maxBuffer: 4 * 1024 * 1024,
  })
  return {
    code: r.status ?? (r.error ? 127 : 1), stdout: r.stdout ?? '', stderr: r.stderr ?? '',
    timedOut: /** @type {any} */ (r.error)?.code === 'ETIMEDOUT', ms: Date.now() - t,
  }
}

/** gh without prompts, update notices or colour. @param {string} root @param {string[]} args */
const gh = (root, args) => exec('gh', args, { cwd: root, env: { ...process.env, ...GH_ENV } })
/** @param {string} root @param {string[]} args */
const gitCode = (root, args) => exec('git', args, { cwd: root, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } }).code

/** A JSON file's value: undefined when it is missing, INVALID when it does not parse (a BOM is allowed). @param {string} file */
function readSettings(file) {
  let text
  try { text = readFileSync(file, 'utf8') } catch { return undefined }
  try { return JSON.parse(text.replace(/^﻿/, '')) } catch { return INVALID }
}

/** agentlore's own hook commands in a parsed settings file, by Claude Code event. @param {any} data @returns {Record<string, string[]>} */
function ownHooks(data) {
  const hooks = isObject(data) && isObject(data.hooks) ? data.hooks : {}
  /** @type {Record<string, string[]>} */
  const byEvent = {}
  for (const [event, sub] of HOOK_EVENTS) {
    byEvent[event] = (Array.isArray(hooks[event]) ? hooks[event] : [])
      .flatMap((/** @type {any} */ g) => (isObject(g) && Array.isArray(g.hooks) ? g.hooks : []))
      .map((/** @type {any} */ h) => (isObject(h) && typeof h.command === 'string' ? h.command : ''))
      .filter((/** @type {string} */ c) => OWN_HOOK.test(c) && c.includes(sub))
  }
  return byEvent
}

/** 'local' (local-first), 'npx' (the shape init installs) or 'custom'. @param {string} cmd */
const shapeOf = (cmd) => (cmd.includes(LOCAL_BIN) ? 'local' : parseInstalled(cmd) ? 'npx' : 'custom')

/**
 * `{ host, owner, repo }` of a remote URL of the form host/owner/repo (https or ssh), null for anything else (a
 * local path, a GitLab subgroup).
 * @param {string} url
 */
export function githubRepo(url) {
  const m = webUrl(url).match(/^https:\/\/([^/:]+)(?::\d+)?\/([^/]+)\/([^/]+)$/)
  return m ? { host: m[1].toLowerCase(), owner: m[2], repo: m[3] } : null
}

// --- the checks ------------------------------------------------------------------------------------------------------

/**
 * Node.js: the one running this check, and the node and npx on PATH that the hooks get (Claude Code runs them through
 * sh). `hookCommands` are agentlore's hook commands; without any, PATH is not looked at.
 * @param {string[]} hookCommands @param {string} [running]
 */
export function nodeCheck(hookCommands, running = process.versions.node) {
  if (major(running) < 18) return fail('node', `Node.js ${running} runs agentlore, which needs 18 or later`, 'install Node.js 18 or later')
  if (!hookCommands.length) return ok('node', `Node.js ${running}`)
  const onPath = which('node')
  if (!onPath) return warn('node', `Node.js ${running} runs this check, but there is no node on PATH, so the hooks cannot run agentlore`, 'put Node.js 18 or later on PATH')
  let same = false
  try { same = realpathSync(onPath) === realpathSync(process.execPath) } catch {}
  const pathVersion = same ? running : exec(onPath, ['--version']).stdout.trim().replace(/^v/, '')
  if (pathVersion && major(pathVersion) < 18) return fail('node', `the node on PATH is ${pathVersion}; the hooks run it, and agentlore needs 18 or later`, 'put Node.js 18 or later first on PATH')
  if (hookCommands.some((c) => shapeOf(c) === 'npx') && !which('npx')) {
    return fail('node', 'npx is not on PATH, so the hooks cannot run agentlore', `install npm (it ships npx), or npm i -D ${PACKAGE} and run ${npx('init')} so the hooks run the local copy`)
  }
  return ok('node', `Node.js ${running}${pathVersion && pathVersion !== running ? ` (the hooks get ${pathVersion} from PATH)` : ''}`)
}

/** `.agentlore/` and its config.json. @param {string} root @param {any} config */
function configCheck(root, config) {
  if (!existsSync(join(root, '.agentlore'))) return fail('config', 'agentlore is not set up in this repository (no .agentlore/)', `run ${npx('init')}, then commit the result in a pull request`)
  const file = configFile(root)
  if (!existsSync(file)) return fail('config', '.agentlore/ has no config.json, so the hooks do nothing', `run ${npx('init')} to write it`)
  // Read the way the hooks read it (hasConfig in src/config.js).
  const data = readJson(file, INVALID)
  if (!isObject(data)) return fail('config', '.agentlore/config.json is not a valid JSON object, so the hooks do nothing', 'fix the JSON in .agentlore/config.json')
  const problems = []
  if (data.version !== undefined && data.version !== 1) problems.push(`"version" is ${String(JSON.stringify(data.version)).slice(0, 20)}, not 1`)
  if (data.targets !== undefined && !Array.isArray(data.targets)) problems.push('"targets" is not a list')
  const unknown = (Array.isArray(data.targets) ? data.targets : []).filter((/** @type {any} */ t) => !TARGETS.includes(t))
  if (unknown.length) problems.push(`unknown target${unknown.length === 1 ? '' : 's'} ${unknown.map((/** @type {any} */ t) => String(JSON.stringify(t)).slice(0, 30)).join(', ')} (ignored)`)
  const targets = Array.isArray(config?.targets) ? config.targets : []
  const fix = `edit .agentlore/config.json: "version": 1 and "targets" from ${TARGETS.join(', ')}`
  // No target: compile writes no instruction file, so the team's rules reach no agent.
  if (!targets.length) return fail('config', `.agentlore/config.json: ${[...problems, 'no valid target, so no agent gets the team rules'].join('; ')}`, fix)
  if (problems.length) return warn('config', `.agentlore/config.json: ${problems.join('; ')}`, fix)
  return ok('config', `.agentlore/config.json is valid (targets: ${targets.join(', ')})`)
}

/** Whether .agentlore/ reached origin/<base>, as of the last fetch. @param {ReturnType<typeof baseState>} b */
function baseCheck(b) {
  if (!b.origin) return warn('base', 'no origin remote, so agentlore cannot push your learnings or open pull requests', 'add one: git remote add origin <url>')
  const ref = `origin/${b.base}`
  if (!b.fetched) return warn('base', `${ref} was never fetched here, so doctor cannot tell whether .agentlore/ is on it`, `git fetch origin ${b.base}`)
  if (!b.reached) {
    return warn('base', `.agentlore/ is not on ${ref} (as of the last fetch), so your learnings wait in your inbox and no pull request opens`,
      `merge the pull request that adds .agentlore/ into ${b.base}, then git fetch origin ${b.base}`)
  }
  return ok('base', `.agentlore/ is on ${ref} (as of the last fetch)`)
}

/**
 * The Claude Code hooks: in .claude/settings.json (where teammates get them), not turned off, committed.
 * @param {string} root @param {any} config @param {any} settings @param {any} local parsed settings files
 */
function hooksCheck(root, config, settings, local) {
  if (settings === INVALID) return fail('hooks', `${SETTINGS} is not valid JSON, so Claude Code does not run the agentlore hooks`, `fix the JSON in ${SETTINGS}`)
  const userFile = join(claudeDir(), 'settings.json')
  const off = /** @type {Array<[string, any]>} */ ([[SETTINGS, settings], [LOCAL_SETTINGS, local], [tildify(userFile), readSettings(userFile)]])
    .filter(([, data]) => isObject(data) && data.disableAllHooks === true).map(([file]) => file)
  if (off.length) {
    return fail('hooks', `Claude Code hooks are turned off ("disableAllHooks": true in ${off.join(', ')}), so agentlore never runs`, `remove "disableAllHooks" from ${off.join(' and ')}`)
  }
  const shared = ownHooks(settings)
  const mine = ownHooks(local)
  const missing = HOOK_EVENTS.map(([event]) => event).filter((event) => !shared[event].length)
  if (!missing.length) {
    if (gitCode(root, ['check-ignore', '-q', SETTINGS]) === 0) return warn('hooks', `${SETTINGS} is git-ignored, so teammates don't get the hooks`, `un-ignore ${SETTINGS} and commit it`)
    if (gitCode(root, ['ls-files', '--error-unmatch', SETTINGS]) !== 0) return warn('hooks', `the hooks are in ${SETTINGS}, but it is not committed, so teammates don't get them`, `commit ${SETTINGS}`)
    const shapes = [...new Set([...shared.SessionStart, ...shared.SessionEnd].map(shapeOf))]
    return ok('hooks', `SessionStart and SessionEnd hooks in ${SETTINGS} (${shapes.map((s) => SHAPES[s]).join('; ')})`)
  }
  const both = missing.length === 2
  const they = both ? 'the SessionStart and SessionEnd hooks are' : `the ${missing[0]} hook is`
  const fix = `run ${npx('init')} and commit ${SETTINGS}`
  if (missing.every((event) => mine[event].length)) return warn('hooks', `${they} only in ${LOCAL_SETTINGS}, so teammates don't get ${both ? 'them' : 'it'}`, fix)
  if (both && config?.hooks?.gitPostCommit === true) {
    return warn('hooks', `no agentlore hooks in ${SETTINGS}; the git post-commit hook runs capture and promote instead (hooks.gitPostCommit)`, fix)
  }
  const effect = /** @type {Record<string, string>} */ ({
    SessionStart: 'sessions do not get newly merged rules before the regenerated files merge',
    SessionEnd: 'nothing is captured or proposed after your sessions',
  })
  return fail('hooks', `${they} missing from ${SETTINGS}, so ${missing.map((event) => effect[event]).join(' and ')}`, fix)
}

/**
 * What the run of `hook session-start` says about the hook: it must exit 0 within the limit and print nothing or one
 * JSON object.
 * @param {Ran} r
 */
export function judgeHookRun(r) {
  const fix = `run ${npx('lint')} to find a broken or oversized file in .agentlore/; if it finds none, report a bug with ${npx('doctor --json')}`
  if (r.timedOut) return fail('hook-run', `hook session-start did not answer within ${TIMEOUT_MS / 1000} s; Claude Code waits for it at every session start`, fix)
  if (r.code !== 0) return fail('hook-run', `hook session-start exited ${r.code}, so Claude Code gets no team context from it`, fix)
  const out = r.stdout.trim()
  /** @type {any} */
  let data = null
  if (out) { try { data = JSON.parse(out) } catch {} }
  if (out && !isObject(data)) return fail('hook-run', 'hook session-start printed something that is not a JSON object, so Claude Code ignores it', fix)
  if (r.ms > SLOW_HOOK_MS) {
    return warn('hook-run', `hook session-start took ${r.ms} ms; Claude Code waits for it before the first prompt`, `run ${npx('lint')} and remove very large or duplicate rules from .agentlore/`)
  }
  const what = !out ? 'printed nothing (the instruction files are current)'
    : data?.hookSpecificOutput?.additionalContext ? 'printed valid JSON with the team context' : 'printed valid JSON'
  return ok('hook-run', `hook session-start ran in ${r.ms} ms and ${what}`)
}

/**
 * Runs this CLI's own SessionStart hook as Claude Code would, with --read-only: it then records no notice and leaves
 * the git post-commit hook alone. Never npx, so no network.
 * @param {string} root
 */
function hookRunCheck(root) {
  const env = { ...process.env, CLAUDE_PROJECT_DIR: root }
  delete env.AGENTLORE_NESTED // either one makes the hook exit at once without doing anything
  delete env.AGENTLORE_BACKGROUND
  const payload = JSON.stringify({ session_id: 'agentlore-doctor', cwd: root, hook_event_name: 'SessionStart', source: 'startup' })
  return judgeHookRun(exec(process.execPath, [BIN, 'hook', 'session-start', '--read-only'], { cwd: root, input: payload, env }))
}

/** The versions the hook commands pin, against the version running this check. @param {string[]} commands @param {string} [running] */
export function versionCheck(commands, running = version()) {
  const pins = commands.flatMap(hookPins)
  if (!pins.length) return ok('hook-version', 'the hook commands pin no version')
  const fix = `run npx ${PACKAGE}@${running} init and commit ${SETTINGS}`
  const unscoped = pins.find((p) => p.unscoped)
  if (unscoped) return warn('hook-version', `the hooks pin agentlore@${unscoped.ver}, a different npm package name than ${PACKAGE}`, fix)
  const versions = [...new Set(pins.map((p) => p.ver))]
  const ahead = versions.filter((v) => newer(v, running))
  if (ahead.length) {
    return warn('hook-version', `the hooks pin ${ahead.join(', ')}, newer than this agentlore (${running})`, `check with the pinned version: npx ${PACKAGE}@${ahead[0]} doctor`)
  }
  const behind = versions.filter((v) => v !== running)
  if (behind.length) return warn('hook-version', `the hooks pin ${behind.join(', ')}; this agentlore is ${running}`, fix)
  return ok('hook-version', `the hooks pin ${running}, the version running this check`)
}

/**
 * The local-first hook command: node_modules/.bin/agentlore should exist when package.json lists the package. Null
 * when neither package.json nor the hooks mention a local install.
 * @param {string} root @param {string[]} commands
 */
function localBinCheck(root, commands) {
  const listed = hasLocalAgentlore(root)
  const localFirst = commands.some((c) => shapeOf(c) === 'local')
  if (!listed && !localFirst) return null
  if (!localFirst) {
    return warn('local-bin', `package.json lists ${PACKAGE}, but the hooks run npx, a few hundred ms slower at every session start`, `run ${npx('init')} and commit ${SETTINGS}`)
  }
  if (!listed) {
    return warn('local-bin', `the hooks run ${LOCAL_BIN} first, but package.json does not list ${PACKAGE}`, `npm i -D ${PACKAGE}, or run ${npx('init')} to switch the hooks back to npx`)
  }
  let runnable = false
  try { accessSync(join(root, LOCAL_BIN), constants.X_OK); runnable = true } catch {}
  if (!runnable) return warn('local-bin', `package.json lists ${PACKAGE}, but ${LOCAL_BIN} is missing, so the hooks fall back to npx`, 'run npm install (or your package manager\'s install)')
  const installed = readJson(join(root, 'node_modules', ...PACKAGE.split('/'), 'package.json'), null)?.version
  return ok('local-bin', `${LOCAL_BIN}${typeof installed === 'string' ? ` (${installed.slice(0, 40)})` : ''} is installed; the hooks run it first`)
}

/**
 * gh on PATH and logged in to `host`. `needed`: auto-promote would run, so a missing or logged-out gh is a fail.
 * @param {string} root @param {string} host @param {boolean} needed
 * @returns {{ check: Check, ready: boolean }}
 */
function ghCheck(root, host, needed) {
  const bad = needed ? fail : warn
  const effect = 'so agentlore cannot open pull requests after your sessions; your learnings wait in your inbox'
  if (!which('gh')) return { check: bad('gh', `gh (the GitHub CLI) is not on PATH, ${effect}`, 'install it (https://cli.github.com), then gh auth login'), ready: false }
  const login = `gh auth login${host === 'github.com' ? '' : ` --hostname ${host}`}`
  // Only the exit code and a few words are read: gh's output can hold (masked) token text, and none of it is printed.
  const r = gh(root, ['auth', 'status', '--hostname', host])
  if (r.timedOut) return { check: warn('gh', `gh auth status did not answer within ${TIMEOUT_MS / 1000} s, so doctor cannot tell whether gh is logged in`, 'run gh auth status'), ready: false }
  if (r.code === 0) return { check: ok('gh', `gh is installed and logged in to ${host}`), ready: true }
  if (/timeout|timed out|dial tcp|no such host|network is unreachable|connection refused|could not resolve/i.test(`${r.stdout}\n${r.stderr}`)) {
    return { check: warn('gh', `gh could not reach ${host} to check the login`, 'run gh auth status when you are online'), ready: false }
  }
  return { check: bad('gh', `gh is not logged in to ${host}, ${effect}`, login), ready: false }
}

/**
 * The workflow and its compile job, which regenerates the instruction files after merges. `onGitHub`: origin is not
 * on a known other host.
 * @param {string} root @param {ReturnType<typeof baseState>} b @param {boolean} onGitHub
 */
function workflowCheck(root, b, onGitHub) {
  if (!existsSync(join(root, WORKFLOW))) {
    if (!onGitHub) return ok('workflow', `no ${WORKFLOW}: origin is not on GitHub, so run ${npx('compile')} and commit after merges that change .agentlore/`)
    return warn('workflow', `no ${WORKFLOW}, so nothing regenerates CLAUDE.md and the other instruction files after merges`,
      `run ${npx('init')} and commit the workflow, or run ${npx('compile')} and commit after each merge that changes .agentlore/`)
  }
  if (!workflowRegenerates(root)) {
    return warn('workflow', `${WORKFLOW} has no compile job (compile --pr), so nothing regenerates the instruction files after merges`,
      `delete ${WORKFLOW}, run ${npx('init')} to write the current one, and commit it`)
  }
  if (b.fetched && !fileExistsAt(root, `refs/remotes/origin/${b.base}`, WORKFLOW)) {
    return warn('workflow', `${WORKFLOW} is not on origin/${b.base} (as of the last fetch), so its compile job does not run after merges`, `merge the pull request that adds it into ${b.base}`)
  }
  return ok('workflow', `${WORKFLOW} has the compile job`)
}

/** GitHub's "Allow GitHub Actions to create and approve pull requests": true, false, or null when gh cannot read it. @param {string} root @param {{ host: string, owner: string, repo: string }} gr */
function actionsMayOpenPrs(root, gr) {
  const host = gr.host === 'github.com' ? [] : ['--hostname', gr.host]
  const r = gh(root, ['api', ...host, `repos/${encodeURIComponent(gr.owner)}/${encodeURIComponent(gr.repo)}/actions/permissions/workflow`])
  if (r.code !== 0) return null
  try {
    const v = JSON.parse(r.stdout)?.can_approve_pull_request_reviews
    return typeof v === 'boolean' ? v : null
  } catch { return null }
}

/**
 * Where a secret named AGENTLORE_TOKEN exists: 'repository' or 'organization' (shared with this repository), '' when
 * there is none, null when gh cannot list the secrets. Reads names only; GitHub never returns secret values.
 * @param {string} root @param {{ host: string, owner: string, repo: string }} gr @returns {string | null}
 */
function secretWhere(root, gr) {
  const slug = `${gr.host === 'github.com' ? '' : `${gr.host}/`}${gr.owner}/${gr.repo}`
  const r = gh(root, ['secret', 'list', '--app', 'actions', '--repo', slug])
  if (r.code !== 0) return null
  if (r.stdout.split('\n').some((line) => line.split('\t')[0].trim() === SECRET)) return 'repository'
  const host = gr.host === 'github.com' ? [] : ['--hostname', gr.host]
  const o = gh(root, ['api', ...host, `repos/${encodeURIComponent(gr.owner)}/${encodeURIComponent(gr.repo)}/actions/organization-secrets?per_page=100`])
  if (o.code !== 0) return /HTTP 404|Not Found/i.test(`${o.stdout}\n${o.stderr}`) ? '' : null // 404: no organization
  try {
    const names = JSON.parse(o.stdout)?.secrets
    return Array.isArray(names) && names.some((s) => s?.name === SECRET) ? 'organization' : ''
  } catch { return null }
}

/**
 * Whether the compile job can open its pull request: the repository allows Actions to create pull requests, or an
 * AGENTLORE_TOKEN secret exists. Reading the setting needs admin rights; without them the answer is "unknown".
 * @param {string} root @param {{ host: string, owner: string, repo: string }} gr @param {boolean} ghReady
 */
function actionsPrCheck(root, gr, ghReady) {
  const slug = `${gr.owner}/${gr.repo}`
  const page = `https://${gr.host}/${slug}/settings/actions`
  const turnOn = `turn on "Allow GitHub Actions to create and approve pull requests" under Workflow permissions at ${page} ` +
    `(an organization owner may have to allow it first), or add a repository secret ${SECRET} (a fine-grained token with contents and pull requests write)`
  const manual = `check by hand: ${page}, Workflow permissions, "Allow GitHub Actions to create and approve pull requests"; or add a repository secret ${SECRET}`
  if (!ghReady) return warn('actions-pr', `unknown whether GitHub lets Actions open pull requests in ${slug} (gh is not ready, see gh)`, manual)
  const allowed = actionsMayOpenPrs(root, gr)
  const secret = secretWhere(root, gr)
  if (secret) return ok('actions-pr', `the compile job can open pull requests in ${slug}: an ${SECRET} ${secret} secret is set`)
  if (allowed === true) return ok('actions-pr', `GitHub lets Actions open pull requests in ${slug}`)
  const effect = 'so the compile job fails after each merge and CLAUDE.md is not regenerated'
  if (allowed === false && secret === '') return fail('actions-pr', `GitHub does not let Actions open pull requests in ${slug}, and there is no ${SECRET} secret, ${effect}`, turnOn)
  if (allowed === false) {
    return warn('actions-pr', `GitHub does not let Actions open pull requests in ${slug}, and doctor could not list the secrets to see whether ${SECRET} is set`, `${turnOn}; nothing to do if ${SECRET} exists`)
  }
  return warn('actions-pr', `unknown whether GitHub lets Actions open pull requests in ${slug}: reading the setting needs admin rights${secret === '' ? `, and there is no ${SECRET} secret` : ''}`, manual)
}

/** Paused for this developer, or auto-promote off for the team. @param {string} root @param {any} config */
function pausedCheck(root, config) {
  const p = pauseState(root)
  if (p.byPause) {
    return warn('paused', `paused for you here${p.since ? ` since ${when(p.since)}` : ''}: nothing is captured or proposed after your sessions`,
      `run ${npx('resume')}${p.byEnv ? ' and unset AGENTLORE_AUTO' : ''}`)
  }
  if (p.byEnv) return warn('paused', 'paused for you: AGENTLORE_AUTO=0 is set in your environment', 'unset AGENTLORE_AUTO')
  if (config?.promote?.auto === false) {
    return warn('paused', 'auto-promote is off for the team (promote.auto: false), so your learnings wait in your inbox', `run ${npx('promote')} by hand, or set promote.auto to true in .agentlore/config.json`)
  }
  return ok('paused', 'not paused; auto-promote is on')
}

/**
 * The private-data sources: on only with the team config and this developer's own opt-in. Transcripts also need the
 * claude CLI.
 * @param {string} root @param {any} config
 */
function privacyCheck(root, config) {
  const team = readJson(configFile(root), null)?.capture
  const label = /** @type {Record<string, string>} */ ({ transcripts: 'transcripts', includeUserLevel: 'user-level files' })
  const parts = []
  for (const key of /** @type {Array<'transcripts'|'includeUserLevel'>} */ (Object.keys(PRIVACY_FLAGS))) {
    const teamOn = isObject(team) && team[key] === true
    const mine = privacyOptIn({ capture: { [key]: true } }, key) // this developer's own opt-in alone
    const env = /** @type {Record<string, string>} */ (PRIVACY_FLAGS)[key]
    if (teamOn && mine) parts.push(`${label[key]} on`)
    else if (teamOn) parts.push(`${label[key]} off (the team allows it; you have not opted in with ${env}=1)`)
    else if (mine) parts.push(`${label[key]} off (you opted in, but the team config has capture.${key} off)`)
    else parts.push(`${label[key]} off`)
  }
  if (config?.capture?.transcripts === true && !which('claude')) {
    return warn('privacy', `${parts.join('; ')}; but the claude CLI is not on PATH, so no transcript is read`, 'put the claude CLI on PATH, or opt out with AGENTLORE_TRANSCRIPTS=0')
  }
  return ok('privacy', parts.join('; '))
}

/**
 * The last background run (and a failed automatic promote, which waits an hour before the next try).
 * @param {string} root @param {{ ghInstalled: boolean, origin: string }} env
 */
function lastRunCheck(root, env) {
  const state = /** @type {Record<string, any>} */ (loadState(root))
  const retryPromote = `run ${npx('promote')} to retry now and see the whole error`
  if (isObject(state.promoteError)) {
    const message = clean(state.promoteError.message || 'unknown error')
    const fix = /is not set up on origin\//.test(message) ? 'merge the pull request that adds .agentlore/ (see base)' : retryPromote
    return warn('last-run', `the last automatic promote failed (${when(state.promoteError.ts)}): ${message}`, fix)
  }
  const log = readLog(root)
  const last = log[log.length - 1]
  if (!last) return ok('last-run', 'no background run yet; one starts when a Claude Code session ends')
  const at = `last background run (${when(last.ts)}, ${clean(last.event || 'manual')})`
  if (last.skipped) return ok('last-run', `${at} skipped: ${last.skipped === 'locked' ? 'another run was in progress' : clean(last.skipped)}`)
  if (last.error) {
    const { promote } = splitRunError(last)
    return warn('last-run', `${at} failed: ${clean(last.error)}`, promote ? retryPromote : `run ${npx('capture')} to see the whole error`)
  }
  const skip = typeof last.promote === 'string' && last.promote.startsWith('skipped: ') ? last.promote.slice(9) : ''
  const still = skip === 'gh not found' ? !env.ghInstalled : skip === 'no origin remote' ? !env.origin : false
  if (still) return warn('last-run', `${at}: promote skipped (${skip})`, SKIP_HINTS[skip])
  return ok('last-run', `${at}: captured ${Number(last.captured) || 0}, promoted ${Number(last.promoted) || 0}`)
}

/**
 * Every check for the repository at `root`, in order. Stops after `config` when agentlore is not set up.
 * @param {string} root @param {any} config @returns {Check[]}
 */
export function diagnose(root, config) {
  const settings = readSettings(join(root, SETTINGS))
  const local = readSettings(join(root, LOCAL_SETTINGS))
  const shared = ownHooks(settings)
  const mine = ownHooks(local)
  const commands = [...Object.values(shared).flat(), ...Object.values(mine).flat()]

  /** @type {Check[]} */
  const checks = [nodeCheck(commands), ok('repo', `git repository at ${tildify(root)}`)]
  const cfg = configCheck(root, config)
  checks.push(cfg)
  // Without a readable config the hooks do nothing (hasConfig), and nothing else applies yet.
  if (!isObject(readJson(configFile(root), null))) return checks

  const b = baseState(root, config)
  checks.push(baseCheck(b))
  checks.push(hooksCheck(root, config, settings, local))
  if (shared.SessionStart.length || mine.SessionStart.length) checks.push(hookRunCheck(root))
  if (commands.length) checks.push(versionCheck(commands))
  const lb = localBinCheck(root, commands)
  if (lb) checks.push(lb)

  // GitHub, or a host agentlore cannot tell apart from it (GitHub Enterprise, a local path); a known other host is not.
  const onGitHub = !b.origin || !NON_GITHUB_HOST.test(b.origin)
  const gr = b.origin ? githubRepo(b.origin) : null
  const host = gr && onGitHub ? gr.host : 'github.com'
  let ghReady = false
  if (onGitHub) {
    const p = pauseState(root)
    const needed = Boolean(b.origin) && config?.promote?.auto !== false && !p.paused
    const g = ghCheck(root, host, needed)
    checks.push(g.check)
    ghReady = g.ready
  } else {
    checks.push(ok('gh', 'not needed: origin is not on GitHub (promote pushes the branch and prints a compare URL)'))
  }
  checks.push(workflowCheck(root, b, onGitHub))
  if (gr && onGitHub && existsSync(join(root, WORKFLOW)) && workflowRegenerates(root)) checks.push(actionsPrCheck(root, gr, ghReady))

  checks.push(pausedCheck(root, config))
  checks.push(privacyCheck(root, config))
  checks.push(lastRunCheck(root, { ghInstalled: Boolean(which('gh')), origin: b.origin }))
  return checks
}

/** @param {string[]} args @param {any} ctx @returns {Promise<number>} */
export async function run(args, ctx) {
  const checks = diagnose(ctx.root, ctx.config)
  const failed = checks.some((c) => c.level === 'fail')
  if (ctx.json) {
    ctx.emit({ ok: !failed, checks })
  } else {
    const width = Math.max(...checks.map((c) => c.id.length))
    for (const c of checks) ctx.out(`${c.level.padEnd(4)}  ${c.id.padEnd(width)}  ${c.message}${c.fix ? `; fix: ${c.fix}` : ''}`)
  }
  return failed ? 1 : 0
}
