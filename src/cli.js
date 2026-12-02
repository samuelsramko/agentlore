import { readFileSync } from 'node:fs'
import { loadConfig } from './config.js'
import { findRoot } from './paths.js'

export const COMMANDS = ['init', 'compile', 'capture', 'promote', 'drift', 'lint', 'prune', 'status', 'pause', 'resume', 'uninstall', 'hook', 'background']

const HELP = `agentlore: team memory for coding agents

Usage: agentlore <command> [flags]

  init                 set up .agentlore/, hooks and CI in this repo (run once)
  compile [--check]    write the team block into CLAUDE.md, AGENTS.md, Cursor, Copilot, Windsurf
  capture              collect local learnings into your private inbox
  promote [--dry-run]  open a draft PR with your learnings (merge = approve)
  drift                what your agent runs with vs the team's context
  lint [--strict]      check rules: schema, size, secrets, prompt injection, conflicts
  prune [--write]      find expired, stale and duplicate rules
  status               inbox, last run, open agentlore PRs
  pause | resume       stop or restart the background capture for you in this repo
  uninstall            remove hooks, CI and generated blocks (rules stay; --purge removes them)

Flags: --json, --quiet, --cwd <dir>, --help, --version
After init, hooks run capture and promote in the background. You don't need to run anything.`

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
      else if (i + 1 < argv.length && !argv[i + 1].startsWith('--') && VALUE_FLAGS.has(k)) flags[k] = argv[++i]
      else flags[k] = true
    } else if (a === '-h') flags.help = true
    else positional.push(a)
  }
  return { flags, positional }
}

const VALUE_FLAGS = new Set(['cwd', 'source', 'event', 'transcript', 'base'])

export function version() {
  try { return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version } catch { return '0.0.0' }
}

/** @param {string[]} argv @returns {Promise<number>} */
export async function main(argv) {
  const { flags, positional } = parseArgs(argv)
  const command = positional[0]
  if (flags.version) { process.stdout.write(version() + '\n'); return 0 }
  if (!command || flags.help && !command || command === 'help') { process.stdout.write(HELP + '\n'); return command ? 0 : (flags.help ? 0 : 2) }
  if (!COMMANDS.includes(command)) { process.stderr.write(`agentlore: unknown command "${command}"\n\n${HELP}\n`); return 2 }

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
