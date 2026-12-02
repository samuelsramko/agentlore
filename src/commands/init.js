// agentlore init: sets up .agentlore/, the Claude Code hooks and the CI workflow, then compiles. See SPEC.md "Init".
import { existsSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { version } from '../cli.js'
import { BEGIN, END, compile } from '../compile.js'
import { DEFAULTS, TARGETS, loadConfig } from '../config.js'
import { loadRules, newRuleId, writeRule } from '../model.js'
import { configFile } from '../paths.js'
import { scrub } from '../scrub.js'
import { fingerprint, readJson, run as exec, similarity, today, writeFileAtomic } from '../util.js'

const USAGE = `Usage: agentlore init [--targets claude,agents,...] [--import] [--no-hooks] [--no-ci]

Sets up agentlore in this repo: .agentlore/, the Claude Code hooks in
.claude/settings.json and the CI workflow, then compiles. Safe to run again.
  --targets   instruction files to write: ${TARGETS.join(', ')}
  --import    turn the bullet lines of CLAUDE.md and AGENTS.md into rules
  --no-hooks  leave .claude/settings.json alone
  --no-ci     leave .github/workflows/agentlore.yml alone`

const FLAGS = new Set(['json', 'quiet', 'cwd', 'help', 'version', 'targets', 'import', 'no-hooks', 'no-ci', 'ci'])
const SETTINGS = '.claude/settings.json'
const WORKFLOW = '.github/workflows/agentlore.yml'
const TEMPLATE = new URL('../../templates/workflow.yml', import.meta.url)
const HOOK_EVENTS = [['SessionStart', 'session-start'], ['SessionEnd', 'session-end']]
/** Our own hook entries: "agentlore hook", with an optional version pin or a .js path. */
const OWN_HOOK = /\bagentlore(?:@\S+|\.js)?\s+hook\b/
const PIN = /\bagentlore@(\d+\.\d+\.\d+[0-9A-Za-z.+-]*)/g
const INVALID = Symbol('invalid')

const README = `# .agentlore

Team rules and decisions for coding agents, kept by agentlore (https://www.npmjs.com/package/agentlore).

- \`rules/<id>.md\`: one rule per file. Only \`status: approved\` rules are compiled.
- \`decisions/<NNNN>-<slug>.md\`: decision records. Only \`status: accepted\` ones are compiled.
- \`config.json\`: settings. Keys left out use the defaults.

Each developer's coding agent learns things as it works. agentlore scrubs those
learnings on the developer's machine and opens a draft pull request that adds
or updates files here. Merging the pull request approves them. agentlore then
writes the merged rules into CLAUDE.md, AGENTS.md and the other instruction
files, inside the block between the agentlore markers.

To change or remove a rule, edit or delete its file here in a pull request.
Don't edit the generated block: \`npx agentlore compile\` rewrites it, and CI
checks that it is up to date.
`

/** @param {any} v @returns {v is Record<string, any>} */
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

/** True when version a is newer than b (numeric major.minor.patch). @param {string} a @param {string} b */
function newer(a, b) {
  const pa = a.split('.').map((n) => parseInt(n, 10) || 0)
  const pb = b.split('.').map((n) => parseInt(n, 10) || 0)
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) > (pb[i] ?? 0)
  return false
}

/** Moves every agentlore@x.y.z pin forward to ver (never backward). @param {string} text @param {string} ver */
const bumpPins = (text, ver) => text.replace(PIN, (m, v) => (newer(ver, v) ? `agentlore@${ver}` : m))

/** SPEC "Init": CLAUDE.md or .claude/ -> claude; AGENTS.md -> agents; ...; none -> claude, agents. @param {string} root */
function detectTargets(root) {
  const has = (/** @type {string} */ rel) => existsSync(join(root, rel))
  const t = []
  if (has('CLAUDE.md') || has('.claude')) t.push('claude')
  if (has('AGENTS.md')) t.push('agents')
  if (has('.cursor')) t.push('cursor')
  if (has('.github/copilot-instructions.md')) t.push('copilot')
  if (has('.windsurf')) t.push('windsurf')
  return t.length ? t : [...DEFAULTS.targets]
}

/** The branch agentlore PRs should target: origin's HEAD, else a local main/master, else the unborn branch. @param {string} root */
function defaultBranch(root) {
  const git = (/** @type {string[]} */ args) => exec('git', args, { cwd: root, timeout: 5000 })
  const head = git(['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'])
  if (head.code === 0 && head.stdout.trim()) return head.stdout.trim().replace(/^origin\//, '')
  for (const b of ['main', 'master']) if (git(['show-ref', '--verify', '--quiet', `refs/heads/${b}`]).code === 0) return b
  if (git(['rev-parse', '--verify', '--quiet', 'HEAD']).code !== 0) return git(['symbolic-ref', '--quiet', '--short', 'HEAD']).stdout.trim()
  return ''
}

/**
 * Adds the agentlore SessionStart/SessionEnd hooks, or moves their version pins forward. Everything else is kept.
 * @param {Record<string, any>} settings @param {string} ver @returns {boolean} changed
 */
function mergeHooks(settings, ver) {
  let changed = false
  if (settings.hooks == null) settings.hooks = {}
  if (!isObject(settings.hooks)) throw new Error('"hooks" is not an object')
  for (const [event, sub] of HOOK_EVENTS) {
    if (settings.hooks[event] == null) settings.hooks[event] = []
    const groups = settings.hooks[event]
    if (!Array.isArray(groups)) throw new Error(`"hooks.${event}" is not a list`)
    const own = groups.flatMap((g) => (isObject(g) && Array.isArray(g.hooks) ? g.hooks : []))
      .filter((h) => isObject(h) && typeof h.command === 'string' && OWN_HOOK.test(h.command))
    if (!own.length) {
      groups.push({ hooks: [{ type: 'command', command: `npx -y agentlore@${ver} hook ${sub}`, timeout: 15 }] })
      changed = true
    }
    for (const h of own) {
      const next = bumpPins(h.command, ver)
      if (next !== h.command) { h.command = next; changed = true }
    }
  }
  return changed
}

/** New text for .claude/settings.json, or null when it needs no change. @param {string} root @param {string} ver */
function planSettings(root, ver) {
  const file = join(root, SETTINGS)
  const cur = existsSync(file) ? readFileSync(file, 'utf8').replace(/^﻿/, '') : null
  /** @type {any} */
  let settings = {}
  if (cur !== null && cur.trim()) {
    try { settings = JSON.parse(cur) } catch { throw new Error(`${SETTINGS} is not valid JSON; fix it or run with --no-hooks`) }
  }
  if (!isObject(settings)) throw new Error(`${SETTINGS} is not a JSON object; fix it or run with --no-hooks`)
  try {
    if (!mergeHooks(settings, ver) && cur !== null) return null
  } catch (e) {
    throw new Error(`${SETTINGS}: ${e instanceof Error ? e.message : e}; fix it or run with --no-hooks`)
  }
  const indent = cur?.match(/\n([ \t]+)"/)?.[1] || 2
  return JSON.stringify(settings, null, indent) + (cur && !cur.endsWith('\n') ? '' : '\n')
}

/** @param {string} root @param {string} ver */
function planWorkflow(root, ver) {
  const file = join(root, WORKFLOW)
  if (!existsSync(file)) return readFileSync(TEMPLATE, 'utf8').replaceAll('{{version}}', ver)
  return bumpPins(readFileSync(file, 'utf8'), ver)
}

/** Top-level bullet lines outside the agentlore block and code fences, with wrapped lines joined. @param {string} text */
export function bulletLines(text) {
  let src = String(text).replace(/\r\n/g, '\n')
  const s = src.indexOf(BEGIN)
  const e = src.indexOf(END)
  if (s !== -1 && e > s) src = src.slice(0, s) + src.slice(e + END.length)
  /** @type {string[]} */
  const out = []
  let fence = ''
  /** @type {string|null} */
  let cur = null
  const flush = () => { if (cur !== null) out.push(cur.trim()); cur = null }
  for (const line of src.split('\n')) {
    const f = line.match(/^ {0,3}(`{3,}|~{3,})/)
    if (f) { flush(); if (!fence) fence = f[1][0]; else if (f[1][0] === fence) fence = ''; continue }
    if (fence) continue
    const m = line.match(/^[-*+][ \t]+(.*)$/)
    if (m) { flush(); cur = m[1]; continue }
    if (cur !== null && /^[ \t]+\S/.test(line) && !/^[ \t]*(?:[-*+]|\d+[.)])[ \t]/.test(line)) { cur += ' ' + line.trim(); continue }
    flush()
  }
  flush()
  return out.filter((b) => b && !/^[-*_\s]*$/.test(b) && !/^\[[ xX]\]\s/.test(b) && !/^@\S+$/.test(b) && !/^\[[^\]]*\]\([^)]*\)$/.test(b))
}

/** Title = first sentence (without its final period); body = the rest. @param {string} text */
export function splitSentence(text) {
  const t = text.replace(/\s+/g, ' ').trim()
  const re = /[.!?](?=\s+\S)/g
  for (let m = re.exec(t); m; m = re.exec(t)) {
    const head = t.slice(0, m.index + 1)
    if (/\b(?:e\.g|i\.e|etc|vs|cf|incl|approx)\.$/i.test(head)) continue
    return { title: head.replace(/\.$/, ''), body: t.slice(m.index + 1).trim() }
  }
  return { title: t.replace(/\.$/, ''), body: '' }
}

/**
 * --import: turns bullet lines of CLAUDE.md and AGENTS.md into approved rules, skipping ones the team already has.
 * @param {string} root @param {(rel: string) => void} onWrite
 */
function importRules(root, onWrite) {
  const known = loadRules(root).map((r) => {
    const title = String(r.data.title ?? r.id)
    return { fp: fingerprint(title, r.body), text: `${title} ${r.body}` }
  })
  const result = { count: 0, from: /** @type {string[]} */ ([]), skipped: 0 }
  for (const rel of ['CLAUDE.md', 'AGENTS.md']) {
    const file = join(root, rel)
    if (!existsSync(file)) continue
    let n = 0
    for (const line of bulletLines(readFileSync(file, 'utf8'))) {
      const clean = scrub(line)
      if (clean.redactions || clean.text.length > 600) { result.skipped++; continue }
      const { title, body } = splitSentence(clean.text)
      const fp = fingerprint(title, body)
      const text = `${title} ${body}`
      if (known.some((k) => k.fp === fp || similarity(k.text, text) >= 0.8)) continue
      const day = today()
      const path = writeRule(root, { id: newRuleId(root, title), title, status: 'approved', scope: ['**'], created: day, updated: day, seen: 1, origin: 'import' }, body)
      onWrite(relative(root, path))
      known.push({ fp, text })
      n++
    }
    if (n) { result.count += n; result.from.push(rel) }
  }
  return result
}

/** Collapses everything under .agentlore/ into one entry. @param {string[]} paths */
const summarize = (paths) => [...new Set(paths.map((p) => (p.startsWith('.agentlore') ? '.agentlore/' : p)))]

/** @param {string[]} args @param {any} ctx @returns {Promise<number>} */
export async function run(args, ctx) {
  const { flags } = ctx
  if (flags.help) { ctx.out(USAGE); return 0 }

  // --targets takes a value; the shared parser treats it as a boolean and leaves the value in args.
  const rest = [...args]
  const targetsArg = flags.targets === true ? rest.shift() : flags.targets
  const badFlag = Object.keys(flags).find((k) => !FLAGS.has(k))
  /** @param {string} msg */
  const usage = (msg) => { ctx.err(`agentlore init: ${msg}\n\n${USAGE}`); ctx.emit({ error: msg }); return 2 }
  if (badFlag) return usage(`unknown flag --${badFlag}`)
  if (rest.length) return usage(`unknown argument "${rest[0]}"`)
  if (flags.targets === true && targetsArg === undefined) return usage('--targets needs a list, e.g. --targets claude,agents')
  /** @type {string[]|undefined} */
  let targets
  if (targetsArg !== undefined) {
    targets = [...new Set(String(targetsArg).split(',').map((t) => t.trim()).filter(Boolean))]
    const unknown = targets.find((t) => !TARGETS.includes(t))
    if (unknown) return usage(`unknown target "${unknown}"; use ${TARGETS.join(', ')}`)
    if (!targets.length) return usage('--targets needs a list, e.g. --targets claude,agents')
  }

  const root = ctx.root
  /** @param {string} msg */
  const fail = (msg) => { ctx.err(`agentlore: ${msg}`); ctx.emit({ error: msg }); return 2 }
  if (!root) return fail('not inside a git repository; run agentlore init from your repo (git init first if it is new)')
  const ver = version()

  // Read and check everything first, so a broken file stops init before anything is written.
  const cfgPath = configFile(root)
  const existingCfg = existsSync(cfgPath) ? readJson(cfgPath, INVALID) : null
  if (existingCfg === INVALID || (existingCfg !== null && !isObject(existingCfg))) return fail('.agentlore/config.json is not valid JSON; fix it and run again')
  /** @type {string|null} */
  let settingsText = null
  if (!flags['no-hooks']) {
    try { settingsText = planSettings(root, ver) } catch (e) { return fail(e instanceof Error ? e.message : String(e)) }
  }

  const fresh = existingCfg === null
  /** @type {string|null} */
  let cfgText = null
  if (fresh) {
    /** @type {Record<string, any>} */
    const data = { version: DEFAULTS.version, targets: targets || detectTargets(root) }
    const base = defaultBranch(root)
    if (base && base !== DEFAULTS.promote.base) data.promote = { base }
    cfgText = JSON.stringify(data, null, 2) + '\n'
  } else if (targets && JSON.stringify(existingCfg.targets) !== JSON.stringify(targets)) {
    cfgText = JSON.stringify({ ...existingCfg, targets }, null, 2) + '\n'
  }

  /** @type {string[]} */ const created = []
  /** @type {string[]} */ const updated = []
  /** @type {string[]} every written path, in order */ const changed = []
  /** @param {string} rel @param {boolean} isNew */
  const record = (rel, isNew) => { (isNew ? created : updated).push(rel); changed.push(rel) }
  /** Writes rel when its content differs. @param {string} rel @param {string} text */
  const put = (rel, text) => {
    const file = join(root, rel)
    const cur = existsSync(file) ? readFileSync(file, 'utf8') : null
    if (cur === text) return
    writeFileAtomic(file, text)
    record(rel, cur === null)
  }

  if (cfgText !== null) put('.agentlore/config.json', cfgText)
  for (const dir of ['rules', 'decisions']) if (!existsSync(join(root, '.agentlore', dir))) put(`.agentlore/${dir}/.gitkeep`, '')
  if (!existsSync(join(root, '.agentlore', 'README.md'))) put('.agentlore/README.md', README)
  const imported = flags.import ? importRules(root, (rel) => record(rel, true)) : null
  if (settingsText !== null) put(SETTINGS, settingsText)
  // The workflow is GitHub Actions: skip it when origin lives elsewhere (GitLab, Bitbucket...), unless --ci forces it.
  const origin = exec('git', ['config', '--get', 'remote.origin.url'], { cwd: root, timeout: 5000 }).stdout.trim()
  const onGitHub = !/(gitlab|bitbucket|codeberg|gitea|forgejo|sr\.ht|dev\.azure\.com|visualstudio\.com)/i.test(origin)
  if (!flags['no-ci'] && (onGitHub || flags.ci)) put(WORKFLOW, planWorkflow(root, ver))
  else if (!flags['no-ci'] && !existsSync(join(root, WORKFLOW))) ctx.err('agentlore: origin is not on GitHub, so the CI workflow was skipped (use --ci to add it anyway)')

  const config = loadConfig(root)
  const plan = compile(root, config, { check: true })
  const existed = new Set(plan.outOfDate.filter((rel) => existsSync(join(root, rel))))
  const result = compile(root, config)
  for (const rel of result.written) record(rel, !existed.has(rel))
  for (const w of result.warnings) ctx.err(`agentlore: ${w}`)
  if (!flags['no-hooks'] && exec('git', ['check-ignore', '-q', SETTINGS], { cwd: root, timeout: 5000 }).code === 0) {
    ctx.err(`agentlore: ${SETTINGS} is git-ignored, so teammates won't get the hooks; un-ignore it to share them`)
  }

  ctx.emit({ root, version: ver, fresh, targets: config.targets, created, updated, imported, compile: result })
  const label = `agentlore: ${fresh ? 'set up' : changed.length ? 'updated' : 'already set up'} for ${config.targets.join(', ')}`
  if (!changed.length) { ctx.out(`${label}; nothing to change`); return 0 }
  ctx.out(label)
  ctx.out(`wrote ${summarize(changed).join(', ')}`)
  if (imported) {
    const skipped = imported.skipped ? ` (skipped ${imported.skipped} with secrets, personal data or over 600 chars)` : ''
    ctx.out(imported.count
      ? `imported ${imported.count} rule${imported.count === 1 ? '' : 's'} from ${imported.from.join(', ')}${skipped}; the original lines are still there, delete them when you like`
      : `nothing new to import from CLAUDE.md or AGENTS.md${skipped}`)
  }
  ctx.out('next: commit these files and push; everything else is automatic')
  return 0
}
