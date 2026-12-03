// The CI workflow init installs (templates/workflow.yml) and the composite action (action/action.yml): pull requests
// are checked against their base, the default branch gets one regenerated-files PR after a merge, and every agentlore
// command line in them is one the CLI accepts.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { parseArgs, usageError, version } from '../src/cli.js'
import { isGeneratedWorkflow } from '../src/commands/init.js'

const workflow = readFileSync(new URL('../templates/workflow.yml', import.meta.url), 'utf8')
const action = readFileSync(new URL('../action/action.yml', import.meta.url), 'utf8')
const ciDoc = readFileSync(new URL('../docs/ci.md', import.meta.url), 'utf8')

test('docs/ci.md shows the workflow exactly as init writes it (any pinned version)', () => {
  const blocks = [...ciDoc.matchAll(/```yaml\n([\s\S]*?)```/g)].map((m) => m[1]).filter((b) => b.startsWith('# Installed by agentlore init'))
  assert.equal(blocks.length, 1, 'docs/ci.md has one copy of the installed workflow')
  assert.ok(isGeneratedWorkflow(blocks[0]), 'regenerate the workflow in docs/ci.md from templates/workflow.yml')
  assert.ok(isGeneratedWorkflow(workflow.replaceAll('{{version}}', version())))
})

/** The text of one job in the workflow (from `  <name>:` to the next job). @param {string} name */
function job(name) {
  const jobs = workflow.slice(workflow.indexOf('\njobs:\n'))
  const start = jobs.indexOf(`\n  ${name}:\n`)
  assert.ok(start >= 0, `no job ${name}`)
  const rest = jobs.slice(start + 1)
  const next = rest.slice(1).search(/\n {2}[a-z][\w-]*:\n/)
  return next === -1 ? rest : rest.slice(0, next + 1)
}

/** Every `agentlore ...` command line in a text, as argv after the binary. @param {string} text */
const commands = (text) => [...text.matchAll(/(?:npx -y @samthebuilder\/agentlore@\{\{version\}\}|bin\/agentlore\.js"?|node "\$bin") ([^\n;|&]+)/g)]
  .map((m) => m[1].replace(/"\$[A-Z_]+"/g, 'ref').trim().split(/\s+/))

test('the workflow checks pull requests against their base, so .agentlore/ edits alone never fail', () => {
  const check = job('check')
  assert.match(check, /if: github\.event_name == 'pull_request'/)
  assert.match(check, /fetch-depth: 2/)
  assert.match(check, /persist-credentials: false/)
  assert.match(check, /npx -y @samthebuilder\/agentlore@\{\{version\}\} lint\n/)
  assert.match(check, /npx -y @samthebuilder\/agentlore@\{\{version\}\} compile --check --base HEAD\^1\n/)
  assert.doesNotMatch(check, /contents: write|pull-requests: write/)
})

test('the workflow regenerates the instruction files in one PR after a push to the default branch', () => {
  assert.match(workflow, /\n {2}push:\n {4}branches-ignore:\n {6}- 'agentlore\/\*\*'\n {4}paths:\n {6}- '\.agentlore\/\*\*'/)
  const compile = job('compile')
  assert.match(compile, /if: github\.event_name == 'workflow_dispatch' \|\| \(github\.event_name == 'push' && github\.ref_name == github\.event\.repository\.default_branch\)/)
  assert.match(compile, /permissions:\n {6}contents: write\n {6}pull-requests: write\n/)
  assert.match(compile, /concurrency:\n {6}group: agentlore-compile\n {6}cancel-in-progress: false/)
  assert.match(compile, /token: \$\{\{ secrets\.AGENTLORE_TOKEN \|\| github\.token \}\}/)
  assert.match(compile, /npx -y @samthebuilder\/agentlore@\{\{version\}\} compile --pr\n/)
  assert.match(compile, /GH_TOKEN: \$\{\{ secrets\.AGENTLORE_TOKEN \|\| github\.token \}\}/)
  assert.match(compile, /GIT_AUTHOR_NAME: github-actions\[bot\]/)
  // the rest of the workflow stays read-only; the review job runs on the schedule only, never on a push
  assert.match(workflow, /\npermissions:\n {2}contents: read\n\njobs:/)
  assert.match(job('review'), /if: github\.event_name == 'schedule' \|\| github\.event_name == 'workflow_dispatch'/)
})

test('every agentlore command in the workflow and the action passes the CLI flag allowlist', () => {
  const lines = [...commands(workflow), ...commands(action)]
  assert.ok(lines.length >= 7, String(lines.length))
  for (const argv of lines) {
    const { flags, positional } = parseArgs(argv)
    assert.equal(usageError(positional[0], flags, positional.slice(1)), '', argv.join(' '))
  }
  assert.ok(lines.some((a) => a.join(' ') === 'compile --pr'))
  assert.ok(lines.some((a) => a.join(' ') === 'compile --check --base ref'))
})

test('the action has a compile mode and checks pull requests against their base', () => {
  assert.match(action, /check\|compile\|review\) ;;/)
  assert.match(action, /if: inputs\.mode == 'compile'/)
  assert.match(action, /GH_TOKEN: \$\{\{ inputs\.token \}\}/)
  assert.match(action, /AGENTLORE_BASE_SHA: \$\{\{ github\.event\.pull_request\.base\.sha \}\}/)
  assert.match(action, /git fetch --quiet --no-tags --depth=1 origin "\$AGENTLORE_BASE_SHA"/)
  assert.match(action, /could not read the base commit, so compile --check is strict/)
})
