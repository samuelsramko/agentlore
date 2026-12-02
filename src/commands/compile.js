// agentlore compile: writes the team block into every target file. See SPEC.md "Compiled block content".
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { compile } from '../compile.js'
import { hasConfig, TARGETS } from '../config.js'
import { configFile, ctxDir } from '../paths.js'

const USAGE = `Usage: agentlore compile [--check] [--json]

Writes the rules and decisions in .agentlore/ into CLAUDE.md, AGENTS.md and the
other configured targets. Text outside the agentlore markers is kept.
  --check   write nothing; exit 1 if a file is out of date (used in CI)`

const FLAGS = new Set(['json', 'quiet', 'cwd', 'help', 'version', 'check'])

/** @param {string[]} args @param {any} ctx @returns {Promise<number>} */
export async function run(args, ctx) {
  if (ctx.flags.help) { ctx.out(USAGE); return 0 }
  const badFlag = Object.keys(ctx.flags).find((k) => !FLAGS.has(k))
  if (badFlag || args.length) {
    ctx.err(`agentlore compile: unknown ${badFlag ? `flag --${badFlag}` : `argument "${args[0]}"`}\n\n${USAGE}`)
    return 2
  }

  const root = ctx.root
  if (!existsSync(ctxDir(root))) {
    ctx.err('agentlore: no .agentlore/ in this repo; run "npx agentlore init" first')
    ctx.emit({ error: 'not-initialized' })
    return 2
  }
  if (existsSync(configFile(root)) && !hasConfig(root)) {
    ctx.err('agentlore: .agentlore/config.json is not valid JSON; fix it and run again')
    ctx.emit({ error: 'invalid-config' })
    return 2
  }
  if (!ctx.config.targets.length) {
    ctx.err(`agentlore: no targets in .agentlore/config.json; use some of ${TARGETS.join(', ')}`)
    ctx.emit({ error: 'no-targets' })
    return 2
  }

  const check = Boolean(ctx.flags.check)
  const result = compile(root, ctx.config, { check })
  for (const w of result.warnings) ctx.err(`agentlore: ${w}`)
  ctx.emit({ check, upToDate: result.outOfDate.length === 0, ...result })

  if (check) {
    if (!result.outOfDate.length) { ctx.out('up to date'); return 0 }
    for (const rel of result.outOfDate) ctx.out(`out of date: ${rel}`)
    ctx.out('run agentlore compile (or npx agentlore compile) and commit the result')
    return 1
  }
  if (!result.written.length) ctx.out('up to date')
  for (const rel of result.written) ctx.out(`${existsSync(join(root, rel)) ? 'updated' : 'removed'} ${rel}`)
  return 0
}
