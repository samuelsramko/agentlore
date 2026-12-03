// agentlore lint [--strict] [--json]: checks every rule and decision (approved, proposed, accepted, superseded)
// for schema, size budget, secrets, prompt injection, conflicts, duplicates, expiry and stale refs, and reports the
// files under .agentlore/ that agentlore never reads (symlinks, non-regular files, files over 64 KB).
// Exit 1 on any error, or on any warning with --strict. See SPEC.md "Lint" and docs/lint.md.
import { existsSync } from 'node:fs'
import { ctxDir } from '../paths.js'
import { formatFindings, plural, runChecks } from '../checks/index.js'

/** @param {string[]} args @param {any} ctx @returns {Promise<number>} */
export async function run(args, ctx) {
  const strict = Boolean(ctx.flags?.strict) || args.includes('--strict')
  if (!existsSync(ctxDir(ctx.root))) {
    ctx.err('agentlore lint: no .agentlore/ in this repository; run agentlore init first')
    return 2
  }
  const { findings, rules, decisions, lines } = runChecks(ctx.root, ctx.config)
  const errors = findings.filter((f) => f.severity === 'error').length
  const warnings = findings.length - errors
  const failed = errors > 0 || (strict && warnings > 0)
  const counted = `${plural(rules.length, 'rule')}, ${plural(decisions.length, 'decision')}, ${lines}/${ctx.config?.budget?.maxLines ?? 200} lines`

  if (ctx.json) {
    ctx.emit({ ok: !failed, strict, errors, warnings, rules: rules.length, decisions: decisions.length, lines, findings })
    return failed ? 1 : 0
  }
  for (const line of formatFindings(findings)) ctx.out(line)
  if (!findings.length) ctx.out(`agentlore lint: ok (${counted})`)
  else {
    const note = !errors && strict ? '; warnings fail with --strict' : ''
    ctx.out(`agentlore lint: ${plural(errors, 'error')}, ${plural(warnings, 'warning')} (${counted})${note}`)
  }
  return failed ? 1 : 0
}
