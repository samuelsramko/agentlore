import { readFileSync } from 'node:fs'
import { TARGETS, loadConfig } from './config.js'
import { findRoot } from './paths.js'

/** Flags every command takes. */
const GLOBAL_FLAGS = ['json', 'quiet', 'cwd', 'help', 'version']
const GLOBAL_USAGE = 'Global flags: --json, --quiet, --cwd <dir>, --help'

/**
 * Every command: the flags it reads besides GLOBAL_FLAGS, how many positional arguments it takes, and its usage.
 * `flags: null` (the internal hook commands) accepts anything: a hook never fails the user's session over a flag.
 * `args: null` leaves positional arguments to the command (init reads the value of --targets from them).
 * A command's new flag must be added here, or the CLI rejects it with exit 2.
 * @type {Record<string, { flags: string[] | null, args: number | null, usage: string }>}
 */
export const SPECS = {
  init: {
    flags: ['targets', 'import', 'remove-originals', 'no-hooks', 'no-ci', 'ci'],
    args: null,
    usage: `Usage: agentlore init [--targets claude,agents,...] [--import [--remove-originals]] [--no-hooks] [--no-ci] [--ci]

Sets up agentlore in this repo: .agentlore/, the Claude Code hooks in
.claude/settings.json and the CI workflow, then compiles. Safe to run again.
  --targets           instruction files to write: ${TARGETS.join(', ')}
  --import            turn the bullet lines of CLAUDE.md and AGENTS.md into rules
  --remove-originals  also delete the bullet lines that are imported rules now
                      (implies --import; exactly those lines, nothing else)
  --no-hooks          leave .claude/settings.json alone
  --no-ci             leave .github/workflows/agentlore.yml alone
  --ci                add the workflow even when origin is not on GitHub`,
  },
  compile: {
    flags: ['check', 'base', 'pr'],
    args: 0,
    usage: `Usage: agentlore compile [--check [--base <ref>]] [--pr] [--json]

Writes the rules and decisions in .agentlore/ into CLAUDE.md, AGENTS.md and the
other configured targets. Text outside the agentlore markers is kept.
  --check        write nothing; exit 1 if a file is out of date
  --base <ref>   with --check (pull requests in CI): files this change leaves as
                 they are on <ref> pass even when behind .agentlore/; only a
                 generated block edited by hand fails
  --pr           compile origin/<base> and open or update one pull request with
                 only the regenerated files (CI, after a merge); it is closed
                 when the files are current. Two decisions with one number:
                 the one merged later is renumbered in that pull request`,
  },
  capture: {
    flags: ['source', 'transcript', 'auto'],
    args: 0,
    usage: `Usage: agentlore capture [--source <id>] [--transcript <path>] [--auto] [--json]

Collects what your coding agents learned on this machine into your private inbox
(outside the repo). Nothing is shared until promote opens a pull request.
  --source <id>        run one source only: claude-memory, claude-local, codex, cursor-local, transcript
  --transcript <path>  the Claude Code session transcript for the transcript source
  --auto               background mode: print nothing, always exit 0`,
  },
  promote: {
    flags: ['dry-run', 'auto', 'verbose'],
    args: 0,
    usage: `Usage: agentlore promote [--dry-run] [--verbose] [--auto] [--json]

Opens a draft pull request with the learnings in your inbox, or adds them to your
open one. Merging the PR approves them. The hooks run this for you after sessions.
The PR changes only .agentlore/; the instruction files are regenerated after the merge.
  --dry-run  show what would be promoted; write and push nothing
  --verbose  also print the scrubbed text of each new learning (what leaves this machine)
  --auto     background mode: silent, respects promote.auto and promote.minIntervalHours`,
  },
  drift: {
    flags: [],
    args: 0,
    usage: `Usage: agentlore drift [--json]

Compares what your agent loads with the team context: out-of-date generated files,
local rules that contradict team rules, unshared learnings, expired rules and stale refs.
Exit 0 when in sync, 1 when something needs attention.`,
  },
  lint: {
    flags: ['strict'],
    args: 0,
    usage: `Usage: agentlore lint [--strict] [--json]

Checks every rule and decision for schema, size budget, secrets, prompt injection,
conflicts, duplicates, expiry and stale refs. Exit 1 on any error.
  --strict  also exit 1 on any warning`,
  },
  prune: {
    flags: ['write', 'in-place', 'pr', 'issue'],
    args: 0,
    usage: `Usage: agentlore prune [--write --in-place | --write | --pr] [--issue] [--json]

Reports expired, stale and duplicate rules; without flags it changes nothing.
  --write --in-place  delete expired and duplicate rules here, then recompile
  --write, --pr       the same on a branch with a pull request; your checkout is not touched
  --issue             open or update the weekly review issue (used in CI)`,
  },
  status: {
    flags: [],
    args: 0,
    usage: `Usage: agentlore status [--json]

Shows your inbox, the last capture and promote, your last agentlore PR (its state
comes from gh when it is installed), the hooks and the last background run, and
says why auto-promote cannot run when it cannot. Changes nothing.`,
  },
  doctor: {
    flags: [],
    args: 0,
    usage: `Usage: agentlore doctor [--json]

Checks the setup and prints one line per check (ok, warn or fail) with the fix:
Node, .agentlore/ on the base branch, the Claude Code hooks (and that they run),
their pinned version, gh, the workflow and the GitHub setting its compile job
needs, pause and privacy settings, and the last background run. Changes nothing;
its only network calls are gh calls with a 5-second limit. Exit 1 on any fail.`,
  },
  pause: {
    flags: [],
    args: 0,
    usage: `Usage: agentlore pause [--json]

Stops the background capture and promote for you in this repo. Your agent still
gets the team context, and nothing changes for your teammates.
Undo with: agentlore resume`,
  },
  resume: {
    flags: [],
    args: 0,
    usage: `Usage: agentlore resume [--json]

Turns the background capture and promote back on for you in this repo.`,
  },
  uninstall: {
    flags: ['dry-run', 'purge'],
    args: 0,
    usage: `Usage: agentlore uninstall [--dry-run] [--purge]

Removes the agentlore hooks from .claude/settings.json, the CI workflow, the generated blocks and files,
and the git post-commit hook. Your rules in .agentlore/ stay; --purge removes them and your local inbox too.
  --dry-run  list what would be removed or edited; change nothing`,
  },
  hook: {
    flags: null,
    args: null,
    usage: `Usage: agentlore hook <session-start|session-end|post-commit> [--read-only]

Internal: what the Claude Code hooks and the git post-commit hook run. Reads the hook
payload on stdin, prints only the SessionStart context, and always exits 0.
  --read-only  session-start prints the same, but records no notice as shown and
               leaves the git post-commit hook alone (what agentlore doctor runs)`,
  },
  background: {
    flags: null,
    args: null,
    usage: `Usage: agentlore background [--event <name>] [--transcript <path>]

Internal: the detached run the hooks start. Runs capture --auto, then promote --auto,
appends one line to the log, prints nothing and always exits 0.`,
  },
}

export const COMMANDS = Object.keys(SPECS)

const HELP = `agentlore: team memory for coding agents

Usage: agentlore <command> [flags]

  init                 set up .agentlore/, hooks and CI in this repo (run once)
  compile [--check]    write the team block into CLAUDE.md, AGENTS.md, Cursor, Copilot, Windsurf
  capture              collect local learnings into your private inbox
  promote [--dry-run]  open a draft PR with your learnings (merge = approve)
  drift                what your agent runs with vs the team's context
  lint [--strict]      check rules: schema, size, secrets, prompt injection, conflicts
  prune [--write]      find expired, stale and duplicate rules
  status               inbox, last run, your agentlore PR, and why auto-promote is not running
  doctor               check the setup (hooks, gh, the GitHub setting CI needs) and print the fixes
  pause | resume       stop or restart the background capture for you in this repo
  uninstall            remove hooks, CI and generated blocks (rules stay; --purge removes them)

Flags: --json, --quiet, --cwd <dir>, --help, --version
Run agentlore <command> --help for a command's flags.
After init, hooks run capture and promote in the background. You don't need to run anything.`

/** The usage text `<command> --help` prints. @param {string} command */
export function usage(command) {
  const spec = SPECS[command]
  return spec.flags ? `${spec.usage}\n\n${GLOBAL_USAGE}` : spec.usage
}

/** @param {string[]} argv */
export function parseArgs(argv) {
  /** @type {Record<string, any>} */
  const flags = {}
  const positional = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--') { positional.push(...argv.slice(i + 1)); break }
    if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split('=', 2)
      if (v !== undefined) flags[k] = v
      // A value never starts with '-': in `--source -h` the -h is the help flag, and --source has no value.
      else if (i + 1 < argv.length && !argv[i + 1].startsWith('-') && VALUE_FLAGS.has(k)) flags[k] = argv[++i]
      else flags[k] = true
    } else if (a === '-h') flags.help = true
    else positional.push(a)
  }
  return { flags, positional }
}

const VALUE_FLAGS = new Set(['cwd', 'source', 'event', 'transcript', 'base'])

/**
 * What is wrong with a command line, or '' when nothing is: a flag the command does not take, a value flag without
 * its value, or a positional argument it does not take.
 * @param {string} command @param {Record<string, any>} flags @param {string[]} args positional arguments after the command
 */
export function usageError(command, flags, args) {
  const spec = SPECS[command]
  if (spec.flags) {
    const allowed = new Set([...GLOBAL_FLAGS, ...spec.flags])
    const bad = Object.keys(flags).find((k) => !allowed.has(k))
    if (bad !== undefined) return `unknown flag --${bad}`
    const empty = Object.keys(flags).find((k) => VALUE_FLAGS.has(k) && (flags[k] === true || flags[k] === ''))
    if (empty !== undefined) return `--${empty} needs a value`
  }
  if (spec.args !== null && args.length > spec.args) return `unknown argument "${args[spec.args]}"`
  return ''
}

/** package.json ({} when it cannot be read). @type {Record<string, any>} */
const MANIFEST = (() => {
  try { return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) } catch { return {} }
})()

export function version() {
  return typeof MANIFEST.version === 'string' ? MANIFEST.version : '0.0.0'
}

/**
 * The npm package name, for every package reference agentlore writes or matches (`npx -y <name>@<version>`, hints,
 * a devDependency). The command it installs is `agentlore` (the bin entry); npx with that bare name and no local
 * install would fetch whatever npm package is called `agentlore`, which is not this one.
 */
export const PACKAGE = typeof MANIFEST.name === 'string' ? MANIFEST.name : '@samthebuilder/agentlore'

/** @param {string[]} argv @returns {Promise<number>} */
export async function main(argv) {
  const { flags, positional } = parseArgs(argv)
  const command = positional[0]
  if (flags.version) { process.stdout.write(version() + '\n'); return 0 }
  if (command === 'help') {
    const topic = positional[1]
    process.stdout.write((topic && COMMANDS.includes(topic) ? usage(topic) : HELP) + '\n')
    return 0
  }
  if (!command) { process.stdout.write(HELP + '\n'); return flags.help ? 0 : 2 }
  if (!COMMANDS.includes(command)) { process.stderr.write(`agentlore: unknown command "${command}"\n\n${HELP}\n`); return 2 }
  // --help (or -h) anywhere on the line prints the usage and never runs the command.
  if (flags.help) { process.stdout.write(usage(command) + '\n'); return 0 }
  const problem = usageError(command, flags, positional.slice(1))
  if (problem) {
    if (flags.json) process.stdout.write(JSON.stringify({ error: problem }, null, 2) + '\n')
    if (!flags.quiet) process.stderr.write(`agentlore ${command}: ${problem}\n\n${usage(command)}\n`)
    return 2
  }

  const cwd = flags.cwd ? String(flags.cwd) : process.cwd()
  const root = findRoot(cwd)
  const json = Boolean(flags.json)
  const quiet = Boolean(flags.quiet)
  const ctx = {
    cwd, root, json, quiet, flags,
    config: loadConfig(root),
    /** @param {string} line */ out: (line) => { if (!quiet && !json) process.stdout.write(line + '\n') },
    /** @param {string} line */ err: (line) => { if (!quiet) process.stderr.write(line + '\n') },
    /** @param {any} obj */ emit: (obj) => { if (json) process.stdout.write(JSON.stringify(obj, null, 2) + '\n') },
  }
  const isHook = command === 'hook' || command === 'background'
  if (!root && !isHook && command !== 'init') { ctx.err('agentlore: not inside a git repository'); return 2 }
  try {
    const mod = await import(`./commands/${command}.js`)
    return await mod.run(positional.slice(1), ctx)
  } catch (e) {
    if (isHook) return 0 // hooks never fail the user's session
    ctx.err(`agentlore ${command}: ${e instanceof Error ? e.message : String(e)}`)
    return 2
  }
}
