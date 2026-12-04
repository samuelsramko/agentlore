// agentlore init: sets up .agentlore/, the Claude Code hooks and the CI workflow, then compiles. See SPEC.md "Init".
import { existsSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { PACKAGE, usage as usageOf, version } from '../cli.js'
import { BEGIN, END, compile } from '../compile.js'
import { DEFAULTS, TARGETS, loadConfig } from '../config.js'
import { loadRules, writeRule } from '../model.js'
import { configFile, rulesDir } from '../paths.js'
import { scrub } from '../scrub.js'
import { SETTINGS, bumpPins, installHooks } from '../settings.js'
import { fingerprint, readJson, resolveInside, run as exec, safeWrite, sameLearning, slugify, today, which } from '../util.js'

// The usage text and the flag allowlist live in SPECS.init in src/cli.js, which also handles --help.
export const WORKFLOW = '.github/workflows/agentlore.yml'
const TEMPLATE = new URL('../../templates/workflow.yml', import.meta.url)
const INVALID = Symbol('invalid')
/** The files --import reads (and --remove-originals edits). */
const IMPORT_FILES = ['CLAUDE.md', 'AGENTS.md']
/** Git hosts that are not GitHub: init skips the workflow for an origin on one of them (unless --ci). */
export const NON_GITHUB_HOST = /(gitlab|bitbucket|codeberg|gitea|forgejo|sr\.ht|dev\.azure\.com|visualstudio\.com)/i
/** What init prints when it adds the workflow: the repository setting (or secret) its compile job needs. */
export const CI_SETTING_LINE = 'CI: turn on "Allow GitHub Actions to create and approve pull requests" (Settings > Actions > General) ' +
  'or add an AGENTLORE_TOKEN secret, so the workflow can update the instruction files after merges'

const README = `# .agentlore

Team rules and decisions for coding agents, kept by agentlore (https://github.com/samuelsramko/agentlore).

- \`rules/<id>.md\`: one rule per file. Only \`status: approved\` rules are compiled.
- \`decisions/<NNNN>-<slug>.md\`: decision records. Only \`status: accepted\` ones are compiled.
- \`confirmations/\`: one small file per developer whose agent learned an existing rule or
  decision too. A rule's \`seen\` count includes them. Delete one to drop that confirmation.
- \`config.json\`: settings. Keys left out use the defaults.

Each developer's coding agent learns things as it works. agentlore scrubs those
learnings on the developer's machine and opens a draft pull request that adds
or updates files here. Merging the pull request approves them.

To change or remove a rule, edit or delete its file here in a pull request.
Reviewers only edit files in .agentlore/; nothing needs to be run.

After each merge, the agentlore workflow regenerates CLAUDE.md, AGENTS.md and
the other instruction files (the block between the agentlore markers) and
opens one pull request with them. Don't edit that block by hand. Without the
workflow, run \`npx ${PACKAGE} compile\` and commit the result.
`

/** @param {any} v @returns {v is Record<string, any>} */
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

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
 * True when the repo's package.json lists PACKAGE as a dependency or devDependency: the hooks then run the installed
 * node_modules/.bin/agentlore first (about 50 ms) instead of npx (0.2 to 0.8 s and a registry lookup).
 * @param {string} root
 */
export function hasLocalAgentlore(root) {
  const pkg = readJson(join(root, 'package.json'), null)
  return isObject(pkg) && ['devDependencies', 'dependencies'].some((k) => isObject(pkg[k]) && typeof pkg[k][PACKAGE] === 'string')
}

/**
 * New text for .claude/settings.json, or null when it needs no change. Only agentlore's own hook entries are added or
 * upgraded, as a text edit: the rest of the file stays byte for byte (see src/settings.js).
 * @param {string} root @param {string} ver @param {boolean} local
 */
function planSettings(root, ver, local) {
  const file = join(root, SETTINGS)
  const cur = existsSync(file) ? readFileSync(file, 'utf8') : null
  try {
    return installHooks(cur, ver, { local })
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    const next = /^could /.test(msg) ? 'add the agentlore hooks by hand, or run with --no-hooks' : 'fix it or run with --no-hooks'
    throw new Error(`${SETTINGS}${/^(is|could) /.test(msg) ? ' ' : ': '}${msg}; ${next}`)
  }
}

/** The workflow file init writes for version `ver`. @param {string} ver */
export const workflowText = (ver) => readFileSync(TEMPLATE, 'utf8').replaceAll('{{version}}', ver)

/** True when `text` is the workflow init generates, for any pinned version (line endings aside). @param {string} text */
export function isGeneratedWorkflow(text) {
  const [head, ...rest] = readFileSync(TEMPLATE, 'utf8').split('{{version}}')
  const esc = (/** @type {string} */ s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(`^${[head, ...rest].map(esc).join('\\d+\\.\\d+\\.\\d+[0-9A-Za-z.+-]*')}$`)
  return re.test(String(text).replace(/\r\n/g, '\n'))
}

/** @param {string} root @param {string} ver */
function planWorkflow(root, ver) {
  const file = join(root, WORKFLOW)
  if (!existsSync(file)) return workflowText(ver)
  return bumpPins(readFileSync(file, 'utf8'), ver)
}

/**
 * @typedef {{ text: string, start: number, end: number }} Bullet a top-level bullet: its text (wrapped lines joined)
 *   and its first and last line (0-based, in `text.split('\n')`)
 */

/** A lone CR or U+2028/2029 left in a line after splitting on \n (and dropping a CRLF's \r). */
const LINE_BREAK = /[\r\u2028\u2029]/

/**
 * The text of a top-level bullet line ("- x", "* x", "+ x"), or null for any other line. The marker is matched by a
 * regex and the rest taken with slice: a single `^[-*+][ \t]+(.*)$` backtracks quadratically on a long run of spaces
 * before a lone \r or U+2028 (`.` stops there, `$` fails, and `[ \t]+` gives back one space at a time). Same result:
 * a line whose text still holds a line break is not a bullet.
 * @param {string} line
 */
function bulletText(line) {
  if (!/^[-*+][ \t]/.test(line)) return null
  let i = 1
  while (line[i] === ' ' || line[i] === '\t') i++
  const rest = line.slice(i)
  return LINE_BREAK.test(rest) ? null : rest
}

/** Top-level bullets outside the agentlore block and code fences, with their line ranges. @param {string} text @returns {Bullet[]} */
export function bulletItems(text) {
  const src = String(text)
  const lines = src.split('\n')
  const s = src.indexOf(BEGIN)
  const e = src.indexOf(END)
  // The lines of the generated block (from the BEGIN line to the END line) are never read.
  const [skipFrom, skipTo] = s !== -1 && e > s ? [src.slice(0, s).split('\n').length - 1, src.slice(0, e).split('\n').length - 1] : [-1, -2]
  /** @type {Bullet[]} */
  const out = []
  let fence = ''
  /** @type {Bullet|null} */
  let cur = null
  const flush = () => { if (cur !== null) out.push({ ...cur, text: cur.text.trim() }); cur = null }
  for (let i = 0; i < lines.length; i++) {
    if (i >= skipFrom && i <= skipTo) { flush(); continue }
    const line = lines[i].replace(/\r$/, '')
    const f = line.match(/^ {0,3}(`{3,}|~{3,})/)
    if (f) { flush(); if (!fence) fence = f[1][0]; else if (f[1][0] === fence) fence = ''; continue }
    if (fence) continue
    const b = bulletText(line)
    if (b !== null) { flush(); cur = { text: b, start: i, end: i }; continue }
    if (cur !== null && /^[ \t]+\S/.test(line) && !/^[ \t]*(?:[-*+]|\d+[.)])[ \t]/.test(line)) { cur.text += ' ' + line.trim(); cur.end = i; continue }
    flush()
  }
  flush()
  return out.filter(({ text: b }) => b && !/^[-*_\s]*$/.test(b) && !/^\[[ xX]\]\s/.test(b) && !/^@\S+$/.test(b) && !/^\[[^\]]*\]\([^)]*\)$/.test(b))
}

/** Top-level bullet lines outside the agentlore block and code fences, with wrapped lines joined. @param {string} text */
export const bulletLines = (text) => bulletItems(text).map((b) => b.text)

/**
 * `text` without the lines of `items`, every other byte kept. A bullet followed by indented lines it does not own
 * (a nested list) stays, so they are never left hanging under the bullet before it.
 * @param {string} text @param {Bullet[]} items @returns {{ text: string, removed: number, kept: number }}
 */
export function removeBullets(text, items) {
  const lines = String(text).split('\n')
  const cut = new Set()
  let kept = 0
  for (const it of items) {
    const next = lines[it.end + 1]
    if (next !== undefined && /^[ \t]+\S/.test(next.replace(/\r$/, ''))) { kept++; continue }
    for (let i = it.start; i <= it.end; i++) cut.add(i)
  }
  return { text: lines.filter((_, i) => !cut.has(i)).join('\n'), removed: items.length - kept, kept }
}

/** Common words that start an English sentence; a tail starting with one is capitalized (a tool name such as pnpm is not). */
const SENTENCE_WORD = /^(?:a|an|the|this|that|these|those|it|its|they|we|you|our|your|otherwise|so|because|since|as|but|and|or|if|when|then|else|never|always|only|also|do|don't|use|keep|avoid|prefer|run|check|make|see|ask|add|put|write|read|no|not)\b/i

/**
 * Title = first sentence (without its final period); body = the rest. A single sentence "Do X - why" is split at the
 * dash into title "Do X" and body "Why." (the head must have 3 or more words and no open code span or parenthesis).
 * Otherwise a single sentence is the title alone: it is the whole instruction, and a body repeating it would make the
 * compiled line say it twice. Linear in the length of `text` (only the first dash is considered).
 * @param {string} text
 */
export function splitSentence(text) {
  const t = text.replace(/\s+/g, ' ').trim()
  const re = /[.!?](?=\s+\S)/g
  for (let m = re.exec(t); m; m = re.exec(t)) {
    // An abbreviation ("e.g.") does not end the sentence. Only the 9 characters up to the period are looked at
    // ("approx." and the character before it), so many periods cost no more than one each.
    if (/(?:^|\W)(?:e\.g|i\.e|etc|vs|cf|incl|approx)\.$/i.test(t.slice(Math.max(0, m.index - 8), m.index + 1))) continue
    return { title: t.slice(0, m.index + 1).replace(/\.$/, ''), body: t.slice(m.index + 1).trim() }
  }
  const m = / [-\u2013\u2014] (?=[A-Za-z`])/.exec(t)
  if (m) {
    const head = t.slice(0, m.index).replace(/[,;:]$/, '')
    const tail = t.slice(m.index + m[0].length)
    const split = head.split(' ').length >= 3 && tail.split(' ').length >= 2 &&
      (head.match(/`/g) || []).length % 2 === 0 && head.lastIndexOf('(') <= head.lastIndexOf(')')
    if (split) {
      const body = SENTENCE_WORD.test(tail) ? tail[0].toUpperCase() + tail.slice(1) : tail
      return { title: head, body: /[\w`)'"]$/.test(body) ? `${body}.` : body }
    }
  }
  return { title: t.replace(/\.$/, ''), body: '' }
}

/** Words a cut slug should not end on. */
const TRAILING = new Set(['a', 'an', 'the', 'of', 'to', 'for', 'with', 'and', 'or', 'in', 'on', 'at', 'by', 'from', 'into', 'than'])

/**
 * A short id for an imported rule: the title's words up to 48 characters, cut at a word (not on "the", "of"...),
 * without examples ("e.g. ..."), asides in parentheses or code-span backticks. Not unique yet (see `uniqueId`).
 * @param {string} title
 */
export function ruleSlug(title) {
  let t = String(title).replace(/`([^`]*)`/g, '$1').replace(/\([^()]*\)/g, ' ')
  const eg = t.search(/\b(?:e\.g|i\.e|etc|for example|such as)\b/i) // everything from an example on is left out
  if (eg !== -1) t = t.slice(0, eg)
  const words = /[a-z0-9]/i.test(t) ? slugify(t, 1000).split('-').filter(Boolean) : []
  /** @type {string[]} */
  const out = []
  let len = 0
  for (const w of words) {
    if (len + (out.length ? 1 : 0) + w.length > 48) break
    len += (out.length ? 1 : 0) + w.length
    out.push(w)
  }
  while (out.length > 1 && TRAILING.has(/** @type {string} */ (out.at(-1)))) out.pop()
  return out.join('-') || slugify(title)
}

/** `base`, or `base-2`, `base-3`... the first one not taken by a rule or a file. @param {string} root @param {string} base @param {Set<string>} taken */
function uniqueId(root, base, taken) {
  let id = base
  for (let i = 2; taken.has(id) || existsSync(join(rulesDir(root), `${id}.md`)); i++) id = `${base}-${i}`
  return id
}

/**
 * --import: turns bullet lines of CLAUDE.md and AGENTS.md into approved rules, skipping ones the team already has
 * (`sameLearning`: same fingerprint, similar text, or a near-identical title, as capture and promote match them).
 * With `remove`, deletes the bullet lines that are imported rules: those imported now, and those identical to a rule
 * an earlier --import created (so `init --import --remove-originals` after a plain `--import` cleans up too).
 * @param {string} root @param {{ remove: boolean }} opts
 * @param {(rel: string) => void} onWrite a rule file was created @param {(rel: string) => void} onEdit a source file was edited
 */
function importRules(root, opts, onWrite, onEdit) {
  const rules = loadRules(root)
  const known = rules.map((r) => ({ title: String(r.data.title ?? r.id), body: r.body }))
  const taken = new Set(rules.map((r) => r.id))
  const fromImport = new Set(rules.filter((r) => String(r.data.origin ?? '') === 'import').map((r) => fingerprint(String(r.data.title ?? r.id), r.body)))
  const result = { count: 0, from: /** @type {string[]} */ ([]), skipped: 0, removed: 0, kept: 0, edited: /** @type {string[]} */ ([]) }
  for (const rel of IMPORT_FILES) {
    const file = join(root, rel)
    if (!existsSync(file)) continue
    const text = readFileSync(file, 'utf8')
    let n = 0
    /** @type {Bullet[]} */
    const drop = []
    for (const item of bulletItems(text)) {
      const clean = scrub(item.text)
      if (clean.redactions || clean.text.length > 600) { result.skipped++; continue }
      const { title, body } = splitSentence(clean.text)
      const fp = fingerprint(title, body)
      if (!known.some((k) => sameLearning(k, { title, body }))) {
        const day = today()
        const id = uniqueId(root, ruleSlug(title), taken)
        const path = writeRule(root, { id, title, status: 'approved', scope: ['**'], created: day, updated: day, seen: 1, origin: 'import' }, body)
        onWrite(relative(root, path))
        known.push({ title, body })
        taken.add(id)
        fromImport.add(fp)
        n++
      }
      if (opts.remove && fromImport.has(fp)) drop.push(item)
    }
    if (n) { result.count += n; result.from.push(rel) }
    if (drop.length) {
      const cut = removeBullets(text, drop)
      result.kept += cut.kept
      if (cut.removed) {
        safeWrite(root, rel, cut.text) // a symlink inside the repo is written at its target and kept
        onEdit(rel)
        result.removed += cut.removed
        result.edited.push(rel)
      }
    }
  }
  return result
}

/** Collapses everything under .agentlore/ into one entry. @param {string[]} paths */
const summarize = (paths) => [...new Set(paths.map((p) => (p.startsWith('.agentlore') ? '.agentlore/' : p)))]

/** "once a day", "every 6 h", or "after every session" for promote.minIntervalHours. @param {any} hours */
function cadence(hours) {
  const h = Number(hours)
  if (!(h > 0)) return 'after every session'
  if (h === 24) return 'at most once a day'
  return `at most once every ${h} h`
}

/** @param {string[]} args @param {any} ctx @returns {Promise<number>} */
export async function run(args, ctx) {
  const { flags } = ctx

  // src/cli.js has already rejected flags init does not take (and handled --help). --targets takes a value; the
  // shared parser treats it as a boolean and leaves the value in args.
  const rest = [...args]
  const targetsArg = flags.targets === true ? rest.shift() : flags.targets
  /** @param {string} msg */
  const usage = (msg) => { ctx.err(`agentlore init: ${msg}\n\n${usageOf('init')}`); ctx.emit({ error: msg }); return 2 }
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
  const hooks = !flags['no-hooks']
  const removeOriginals = Boolean(flags['remove-originals'])
  const doImport = Boolean(flags.import) || removeOriginals

  const root = ctx.root
  /** @param {string} msg */
  const fail = (msg) => { ctx.err(`agentlore: ${msg}`); ctx.emit({ error: msg }); return 2 }
  if (!root) return fail('not inside a git repository; run agentlore init from your repo (git init first if it is new)')
  const ver = version()
  const local = hooks && hasLocalAgentlore(root)

  // Read and check everything first, so a broken file stops init before anything is written.
  // Nothing is written through a symlink that leaves the repository (a committed `.claude -> ~/.claude`, say).
  const writes = ['.agentlore/config.json', '.agentlore/README.md', ...(hooks ? [SETTINGS] : []), ...(flags['no-ci'] ? [] : [WORKFLOW]), ...(removeOriginals ? IMPORT_FILES : [])]
  for (const rel of writes) {
    try { resolveInside(root, join(root, rel)) } catch (e) { return fail(`${e instanceof Error ? e.message : e}; nothing was changed`) }
  }
  const cfgPath = configFile(root)
  const existingCfg = existsSync(cfgPath) ? readJson(cfgPath, INVALID) : null
  if (existingCfg === INVALID || (existingCfg !== null && !isObject(existingCfg))) return fail('.agentlore/config.json is not valid JSON; fix it and run again')
  /** @type {string|null} */
  let settingsText = null
  if (hooks) {
    try { settingsText = planSettings(root, ver, local) } catch (e) { return fail(e instanceof Error ? e.message : String(e)) }
  }

  const fresh = existingCfg === null
  /** @type {string|null} */
  let cfgText = null
  // The hooks are Claude Code hooks, and Claude Code reads CLAUDE.md (not AGENTS.md): a repo set up with them gets
  // the claude target, unless --targets says otherwise (then a warning below).
  let addedClaude = false
  if (fresh) {
    let t = targets || detectTargets(root)
    if (!targets && hooks && !t.includes('claude')) { t = ['claude', ...t]; addedClaude = true }
    /** @type {Record<string, any>} */
    const data = { version: DEFAULTS.version, targets: t }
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
  const record = (rel, isNew) => { if (changed.includes(rel)) return; (isNew ? created : updated).push(rel); changed.push(rel) }
  /** Writes rel when its content differs. @param {string} rel @param {string} text */
  const put = (rel, text) => {
    const file = join(root, rel)
    const cur = existsSync(file) ? readFileSync(file, 'utf8') : null
    if (cur === text) return
    safeWrite(root, rel, text) // a symlink inside the repo is written at its target and kept
    record(rel, cur === null)
  }

  if (cfgText !== null) put('.agentlore/config.json', cfgText)
  for (const dir of ['rules', 'decisions']) if (!existsSync(join(root, '.agentlore', dir))) put(`.agentlore/${dir}/.gitkeep`, '')
  if (!existsSync(join(root, '.agentlore', 'README.md'))) put('.agentlore/README.md', README)
  const imported = doImport ? importRules(root, { remove: removeOriginals }, (rel) => record(rel, true), (rel) => record(rel, false)) : null
  if (settingsText !== null) put(SETTINGS, settingsText)
  // The workflow is GitHub Actions: skip it when origin lives elsewhere (GitLab, Bitbucket...), unless --ci forces it.
  const origin = exec('git', ['config', '--get', 'remote.origin.url'], { cwd: root, timeout: 5000 }).stdout.trim()
  const onGitHub = !NON_GITHUB_HOST.test(origin)
  /** @type {string[]} */
  const warnings = []
  if (!flags['no-ci'] && (onGitHub || flags.ci)) put(WORKFLOW, planWorkflow(root, ver))
  else if (!flags['no-ci'] && !existsSync(join(root, WORKFLOW))) warnings.push('origin is not on GitHub, so the CI workflow was skipped (use --ci to add it anyway)')

  const config = loadConfig(root)
  const plan = compile(root, config, { check: true })
  const existed = new Set(plan.outOfDate.filter((rel) => existsSync(join(root, rel))))
  const result = compile(root, config)
  for (const rel of result.written) record(rel, !existed.has(rel))
  warnings.push(...result.warnings)
  if (hooks && exec('git', ['check-ignore', '-q', SETTINGS], { cwd: root, timeout: 5000 }).code === 0) {
    warnings.push(`${SETTINGS} is git-ignored, so teammates won't get the hooks; un-ignore it to share them`)
  }
  if (hooks && !config.targets.includes('claude')) {
    warnings.push('the Claude Code hooks are installed but the claude target is off, so Claude Code never loads the team rules (it reads CLAUDE.md, not AGENTS.md); add claude to --targets, or run with --no-hooks')
  }
  const auto = config.promote?.auto !== false
  // Auto-promote opens pull requests with gh; without it the session-end runs keep the learnings in the inbox.
  const gh = hooks && auto && onGitHub ? Boolean(which('gh')) : null
  if (gh === false) warnings.push('gh (the GitHub CLI) is not on PATH, so agentlore cannot open pull requests after your sessions; install it and run gh auth login')
  for (const w of warnings) ctx.err(`agentlore: ${w}`)

  ctx.emit({
    root, version: ver, fresh, targets: config.targets, addedTargets: addedClaude ? ['claude'] : [], created, updated, imported,
    hookCommand: hooks ? (local ? 'local' : 'npx') : null, gh, warnings, compile: result,
  })
  const label = `agentlore: ${fresh ? 'set up' : changed.length ? 'updated' : 'already set up'} for ${config.targets.join(', ')}`
  if (!changed.length) { ctx.out(`${label}; nothing to change`); return 0 }
  // At most 7 lines: this one, "wrote", the import line, the two PR lines, the CI setting and "next".
  ctx.out(addedClaude ? `${label} (claude added: the hooks are for Claude Code, which reads the team rules from CLAUDE.md)` : label)
  ctx.out(`wrote ${summarize(changed).join(', ')}`)
  if (imported) {
    const skipped = imported.skipped ? ` (skipped ${imported.skipped} with secrets, personal data or over 600 chars)` : ''
    const lines = (/** @type {number} */ n) => `${n} original bullet${n === 1 ? '' : 's'}`
    const removed = imported.removed ? ` and removed ${lines(imported.removed)} from ${imported.edited.join(', ')}` : ''
    const kept = imported.kept ? `; kept ${lines(imported.kept)} with nested lines, delete those yourself` : ''
    const left = removeOriginals ? '' : `; the original lines are still there: npx ${PACKAGE} init --import --remove-originals deletes exactly those`
    if (imported.count) ctx.out(`imported ${imported.count} rule${imported.count === 1 ? '' : 's'} from ${imported.from.join(', ')}${removed}${skipped}${left}${kept}`)
    else if (imported.removed) ctx.out(`nothing new to import; removed ${lines(imported.removed)} from ${imported.edited.join(', ')} (already team rules)${skipped}${kept}`)
    else ctx.out(`nothing new to import from CLAUDE.md or AGENTS.md${skipped}${kept}`)
  }
  if (fresh && hooks && auto) {
    const pr = config.promote?.draft === false ? 'a pull request' : 'a draft pull request'
    ctx.out(`when a Claude Code session ends, agentlore opens or updates ${pr} with what your agent learned (${cadence(config.promote?.minIntervalHours)})`)
    ctx.out(`preview it: npx ${PACKAGE} promote --dry-run; opt out for yourself: npx ${PACKAGE} pause`)
  }
  // The workflow's compile job opens a PR after each merge; GitHub refuses that with the default token unless the
  // repository allows it (see compile --pr).
  if (created.includes(WORKFLOW)) ctx.out(CI_SETTING_LINE)
  const base = String(config.promote?.base || DEFAULTS.promote.base)
  // Without the workflow nothing regenerates the instruction files after a merge, so "automatic" would be untrue.
  const after = existsSync(join(root, WORKFLOW))
    ? 'once it merges, the rest is automatic'
    : `there is no CI workflow, so after merges that change .agentlore/ run npx ${PACKAGE} compile and commit`
  ctx.out(`next: commit these files on a branch and open a pull request into ${base}; ${after}`)
  return 0
}
