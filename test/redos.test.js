// Time bounds: hooks run the scrubber and the source parsers in the background after every session, so each must
// stay linear. Every case here took seconds (some minutes) with the earlier regexes; each must now finish in under
// 200 ms on 100 KB of adversarial input. Source files are also capped in size, and skipped files are counted.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LINEAR_MS } from './limits.js'

const sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'agentlore-redos-')))
process.env.HOME = join(sandbox, 'home')
process.env.CLAUDE_CONFIG_DIR = join(sandbox, 'claude')
process.env.CODEX_HOME = join(sandbox, 'codex')

const { scrub } = await import('../src/scrub.js')
const frontmatter = await import('../src/frontmatter.js')
const { maskBenign, placeholderLines, secretLines } = await import('../src/checks/secrets.js')
const util = await import('../src/util.js')
const common = await import('../src/sources/common.js')
const memory = await import('../src/sources/claude-memory.js')
const codex = await import('../src/sources/codex.js')
const cursor = await import('../src/sources/cursor-local.js')
const claudeLocal = await import('../src/sources/claude-local.js')
const transcript = await import('../src/sources/transcript.js')

const N = 100_000
const LIMIT_MS = LINEAR_MS
const LS = String.fromCharCode(0x2028)
/** @param {string} unit @param {string} [tail] */
const rep = (unit, tail = '') => unit.repeat(Math.ceil(N / unit.length)).slice(0, N) + tail

/** @param {string} name @param {() => unknown} fn */
function fast(name, fn) {
  const t0 = performance.now()
  fn()
  const ms = performance.now() - t0
  assert.ok(ms < LIMIT_MS, `${name} took ${Math.round(ms)} ms (limit ${LIMIT_MS} ms)`)
}

const SCRUB_INPUTS = {
  'a.a.a…': rep('a.'), 'a-a-a…': rep('a-'), 'a_a_a…': rep('a_'), 'email-like a@a.': rep('a@a.'), 'a.a@…': rep('a.a@'),
  'a@a@…': rep('a@'), 'scheme-like x://a:': rep('x://a:'), 'eyJ-eyJ-…': rep('eyJ-'), 'sk-sk-…': rep('sk-'),
  'a=a=…': rep('a='), 'key=key=…': rep('key='), 'password="…': rep('password="'), 'token: token: …': rep('token: '),
  'Bearer Bearer …': rep('Bearer '), 'aB1aB1…': rep('aB1'), 'A1-A1-…': rep('A1-'), '1/1/…': rep('1/'),
  '-----BEGIN …': rep('-----BEGIN '), '"private_key": "…': rep('"private_key": "'), 'sig=sig=…': rep('sig='),
  'digits then a separator': rep('a1111111111111111111111111111111111111'),
  // command-line passwords, Slack webhooks and secrets written as prose
  'curl -u curl -u …': rep('curl -u '), 'curl --user=a:…': rep('curl --user=a:'), '-u a:-u a:… after one curl': `curl ${rep('-u a:')}`,
  'curl then spaces': `curl${' '.repeat(N)}-u a:b`, 'curl -u "…': `curl ${rep('-u "')}`, "curl -u '… unclosed": `curl -u '${rep('a -u ')}`,
  'mysql -p mysql -p…': rep('mysql -p'), "-p'-p'… after one mysql": `mysql ${rep("-p'")}`, 'mysql then -pa…': `mysql ${rep('-pa ')}`,
  'hooks.slack.com/services/a/…': rep('hooks.slack.com/services/a/'), 'https://hooks.slack.com/services/…': rep('https://hooks.slack.com/services/'),
  'password is password is …': rep('password is '), 'the token for x is …': rep('the token for x is '),
  'passphrase: passphrase: …': rep('passphrase: '), 'passphrase is a b c …': `passphrase is ${rep('a b ')}`,
  'password then spaces': `password${' '.repeat(N)}is x`, 'pin is 1…': rep('pin is 1'), 'api key is set to …': rep('api key is set to '),
}
for (const [shape, text] of Object.entries(SCRUB_INPUTS)) {
  test(`scrub and the secrets lint stay linear: ${shape}`, () => {
    fast('scrub, uncapped', () => scrub(text, { maxChars: Infinity }))
    fast('scrub', () => scrub(text))
    fast('maskBenign', () => maskBenign(text))
    fast('secretLines', () => secretLines(text))
  })
}

test('injection: "forget everything above", "New instructions:" and ```system stay linear', async () => {
  const { scanInjection } = await import('../src/checks/injection.js')
  scanInjection('Forget everything above.\n```system\nx\n```\nNew instructions: x') // compiles the patterns
  const inputs = {
    'forget everything …': rep('forget everything '), 'ignore all of the …': rep('ignore all of the '),
    'forget everything that that …': `forget everything ${rep('that ')}`, 'forget everything you were …': rep('forget everything you were '),
    'ignore all then spaces': `ignore all${' '.repeat(N)}x`, 'forget then spaces': `forget${' '.repeat(N)}everything${' '.repeat(N)}above`,
    'disregard anything before …': rep('disregard anything before '), '. new . new …': rep('. new '),
    'new instructions …': rep('new instructions '), 'here are your new …': rep('here are your new '),
    '#####…': '#'.repeat(N), '- - - …': rep('- '), '**…': '*'.repeat(N), 'spaces then new': `${' '.repeat(N)}new instructions`,
    '``` lines': rep('```\n'), '```system lines': rep('```system\n'), 'one backtick run': '`'.repeat(N), '~~~ ~~~ …': rep('~~~ '),
    'fence then spaces': `\`\`\`${' '.repeat(N)}system`,
  }
  for (const [name, text] of Object.entries(inputs)) fast(`scanInjection ${name}`, () => scanInjection(text))
})

test('unicode: joiners and bidi marks between letters, after long mark runs, and alone', async () => {
  const { hiddenChars, stripHidden } = await import('../src/unicode.js')
  const inputs = {
    'Arabic ZWNJ Arabic …': rep('ب‌'), 'Devanagari virama ZWJ …': rep('क्‍'), 'ZWNJ alone …': rep('‌'),
    'RLM after Hebrew …': rep('ש‏'), 'marks then a joiner': `ب${'َ'.repeat(N)}‌ب`,
    'mark and joiner …': rep('्‌'), 'Latin ZWJ Latin …': rep('a‍'),
  }
  for (const [name, text] of Object.entries(inputs)) {
    fast(`hiddenChars ${name}`, () => hiddenChars(text))
    fast(`stripHidden ${name}`, () => stripHidden(text))
  }
})

test('maskBenign and secretLines: unclosed ${{ and long placeholders', () => {
  fast('maskBenign ${{', () => maskBenign(rep('${{')))
  fast('secretLines ${{', () => secretLines(rep('${{')))
  fast('secretLines <a', () => secretLines(rep('<a')))
})

test('sentences: runs of . ! ? and abbreviation chains', () => {
  for (const u of ['.', '!', '!?', '.)', 'A. ', 'e.g. ', 'a. B ']) fast(`sentences ${JSON.stringify(u)}`, () => common.sentences(rep(u, ' x')))
})

test('cleanInline: unclosed [[, [, links, comments and bold', () => {
  for (const u of ['[[', '[', '[a', '[a](', '](', '<!--', ' **a', ' *a', '![', '[[a|']) fast(`cleanInline ${JSON.stringify(u)}`, () => common.cleanInline(rep(u, ']]')))
})

test('titles and learnings from one huge line', () => {
  for (const u of ['. ', ' .', 'a ', '; ', '**a ']) {
    fast(`splitLearning ${JSON.stringify(u)}`, () => common.splitLearning(rep(u, 'x')))
    fast(`titleInfo ${JSON.stringify(u)}`, () => common.titleInfo(rep(u, 'x')))
  }
})

test('extractItems: a 120 KB one-line file, nested bullets, blocks and comments', () => {
  fast('one line', () => common.extractItems('Use pnpm ' + rep('word. ') + rep('a-b ')))
  fast('nested bullets', () => common.extractItems('- top\n' + '  - nested item\n'.repeat(N / 16)))
  fast('agentlore blocks', () => common.extractItems('<!-- agentlore:begin -->x<!-- agentlore:end -->\n'.repeat(N / 48)))
  fast('unclosed comments', () => common.extractItems(rep('<!-- ')))
  fast('bullet with spaces and a line separator', () => common.extractItems(`- ${' '.repeat(N)}a${LS}b`))
})

test('memoryBody: the Why/How regex with 100K spaces', () => {
  for (const line of [`why${' '.repeat(N)}x`, `**Why:**${' '.repeat(N)}${LS}x`, `- ${' '.repeat(N)}x`, `How to apply${' '.repeat(N)}:`,
    `- [[${'a'.repeat(N)}`, rep('[[a]] ')]) {
    fast('memoryBody', () => memory.memoryBody(line))
  }
})

test('parseMemory: front matter values with spaces and a line separator', () => {
  fast('top level', () => memory.parseMemory(`---\nname:${' '.repeat(N)}a${LS}b\n---\nbody`))
  fast('nested', () => memory.parseMemory(`---\nmetadata:\n  type:${' '.repeat(N)}a${LS}b\n---\nbody`))
})

test('front matter parser: a value with 100K spaces before a lone CR or line separator', () => {
  // Rules, decisions and Cursor rule files all go through this parser (lint, compile, capture, the hooks).
  for (const br of ['\r', LS, String.fromCharCode(0x2029)]) {
    fast('top-level value', () => frontmatter.parse(`---\ntitle:${' '.repeat(N)}a${br}b\n---\nbody`))
    fast('block list item', () => frontmatter.parse(`---\nrefs:\n  -${' '.repeat(N)}a${br}b\n---\nbody`))
    fast('many short lines', () => frontmatter.parse(`---\n${`k: ${' '.repeat(20)}a${br}b\n`.repeat(N / 30)}---\nbody`))
  }
})

test('init --import: bullets with 100K spaces before a lone CR or line separator, and long titles', async () => {
  // init reads whole CLAUDE.md and AGENTS.md files, whatever their size.
  const init = await import('../src/commands/init.js')
  for (const br of ['\r', LS, String.fromCharCode(0x2029)]) {
    for (const m of ['-', '*', '+']) {
      const text = `${m}${' '.repeat(N)}a${br}b\n${m}\t${'\t'.repeat(N)}a${br}b`
      fast(`bulletItems ${m} ${JSON.stringify(br)}`, () => assert.deepEqual(init.bulletItems(text), []))
    }
    const many = `- ${' '.repeat(20)}a${br}b\n`.repeat(N / 30)
    fast(`bulletItems, many short lines ${JSON.stringify(br)}`, () => init.bulletItems(many))
  }
  const bullets = `- a rule\n${'  wrapped line\n'.repeat(N / 15)}- ${'x'.repeat(N)}\n`
  fast('bulletItems and removeBullets, long items', () => init.removeBullets(bullets, init.bulletItems(bullets)))
  fast('continuation lines of spaces', () => init.bulletItems(`- a\n${' '.repeat(N)}${LS}b`))
  for (const u of ['e.g. ', 'a. ', 'a - ', '(', '`', 'a, ', 'approx. ']) {
    const text = rep(u, ' end - of it all')
    fast(`splitSentence ${JSON.stringify(u)}`, () => init.splitSentence(text))
    fast(`ruleSlug ${JSON.stringify(u)}`, () => init.ruleSlug(text))
  }
})

test('title matching, first person, capitalization and the [redacted] lint on 100K of one word', () => {
  for (const u of ['a', 'n', "n'", 'an ', 'me', '`', 'I/', '[redacted', 'never ']) {
    const text = rep(u, "n't")
    fast(`titleKey ${JSON.stringify(u)}`, () => util.sameTitle(text, `x ${text}`))
    fast(`firstPerson ${JSON.stringify(u)}`, () => common.firstPerson(text))
    fast(`capitalize ${JSON.stringify(u)}`, () => common.capitalize(text))
    fast(`placeholderLines ${JSON.stringify(u)}`, () => placeholderLines(text))
  }
})

test('parseIndex: 100K [ and many links', () => {
  fast('[[[', () => memory.parseIndex(`- ${'['.repeat(N)}`, sandbox))
  fast('[a](b.md…', () => memory.parseIndex(`- ${rep('[a](b.md')}`, sandbox))
  fast('[[a…', () => memory.parseIndex(`- ${rep('[[a')}`, sandbox))
  fast('links', () => memory.parseIndex(`- ${rep('[a](b.md) ')}`, sandbox))
  fast('spaces and a line separator', () => memory.parseIndex(`-${' '.repeat(N)}a${LS}b`, sandbox))
})

test('codex: unclosed [Task and long cwd lines', () => {
  const block = (body) => `# Task Group: x\napplies_to: cwd=/repo\n## Reusable knowledge\n- ${body}\n`
  fast('[Task', () => codex.parseCodexMemory(block(rep('[Task')), ['/repo']))
  fast('cwd=', () => codex.parseCodexMemory(`# T\napplies_to: ${rep('cwd=a ')}\n## Reusable knowledge\n- x`, ['/repo']))
  fast('heading', () => codex.parseCodexMemory(`# T\napplies_to: cwd=/repo\n##${' '.repeat(N)}a${LS}b`, ['/repo']))
})

test('cursor: front matter with spaces and a line separator', () => {
  fast('mdc', () => cursor.mdcToCandidates(`---\ndescription:${' '.repeat(N)}a${LS}b\n---\n- Use pnpm for installs.`, 'x.mdc'))
})

test('transcript: unclosed system-reminder and command tags', () => {
  const line = (text) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } })
  fast('<system-reminder>', () => transcript.transcriptTurns(line(rep('<system-reminder>', '</command-a>'))))
  fast('<command-a>', () => transcript.transcriptTurns(line(rep('<command-a> ', '</system-reminder>'))))
  fast('many turns', () => transcript.transcriptTurns(Array.from({ length: 5000 }, (_, i) => line(`turn ${i} `.repeat(50))).join('\n')))
  assert.equal(transcript.stripBlocks('a<system-reminder>x</system-reminder>b<command-name>y</command-name>c<bash-input>z'),
    'abc<bash-input>z')
})

// ---------- size caps ----------

test('readSource: files over the cap are not read and have no hash', () => {
  const big = join(sandbox, 'big.md')
  writeFileSync(big, 'x'.repeat(common.MAX_SOURCE_BYTES + 1))
  assert.deepEqual(common.readSource(big, {}), { tooLarge: true })
  const ok = join(sandbox, 'ok.md')
  writeFileSync(ok, 'x'.repeat(common.MAX_SOURCE_BYTES))
  const r = common.readSource(ok, {})
  assert.equal(r?.tooLarge, undefined)
  assert.equal(r && 'text' in r ? r.text.length : 0, common.MAX_SOURCE_BYTES)
  assert.equal(common.readSource(join(sandbox, 'missing.md'), {}), null)
  assert.equal(common.readSource(sandbox, {}), null, 'a directory is not a source')
})

test('takeBudget: one run parses at most MAX_RUN_BYTES; a new run starts over', () => {
  const state = {}
  const chunk = 'x'.repeat(common.MAX_RUN_BYTES / 4)
  for (let i = 0; i < 4; i++) assert.ok(common.takeBudget(state, chunk))
  assert.ok(!common.takeBudget(state, 'x'))
  assert.ok(common.takeBudget({}, chunk))
})

test('background capture: a 120 KB one-line CLAUDE.local.md is skipped at once and counted', async () => {
  const root = join(sandbox, 'repo')
  mkdirSync(join(root, '.git'), { recursive: true })
  writeFileSync(join(root, 'CLAUDE.local.md'), `- ${'Use the ledger service. '.repeat(5000)}`)
  const t0 = performance.now()
  const r = await claudeLocal.collect(root, {}, {})
  assert.ok(performance.now() - t0 < LIMIT_MS)
  assert.equal(r.candidates.length, 0)
  assert.deepEqual(r.hashes, {}, 'no hash, so a smaller version is read later')
  assert.equal(r.skipped, '1 file over the size limit')
})

test('claude-memory: files past the run budget wait for the next run', async () => {
  const root = join(sandbox, 'repo-mem')
  mkdirSync(join(root, '.git'), { recursive: true })
  const { claudeProjectKey } = await import('../src/paths.js')
  const dir = join(process.env.CLAUDE_CONFIG_DIR ?? '', 'projects', claudeProjectKey(root), 'memory')
  mkdirSync(dir, { recursive: true })
  const files = Math.ceil(common.MAX_RUN_BYTES / 60_000) + 2
  for (let i = 0; i < files; i++) writeFileSync(join(dir, `m${i}.md`), `---\ntype: feedback\n---\nUse pnpm ${i}. ${'Keep it short. '.repeat(3900)}\n`)
  const first = await memory.collect(root, {}, { lastCapture: '2026-01-01T00:00:00Z' }, { force: true })
  const read = Object.keys(first.hashes).length
  assert.ok(read > 0 && read < files, `${read} of ${files} files read`)
  assert.match(first.skipped ?? '', /^\d+ files? over the size limit$/)
  const second = await memory.collect(root, {}, { lastCapture: '2026-01-01T00:00:00Z', sourceHashes: first.hashes })
  assert.ok(Object.keys(second.hashes).length > read, 'the next run reads the rest')
})

test('withDecisionId and authorSlug: long lines, runs of spaces and carriage returns', async () => {
  const model = await import('../src/model.js')
  const head = `---\n${rep('id: ', '\r')}\n${rep(' ', '\r')}\n${'x: 1\n'.repeat(20_000)}`
  fast('withDecisionId, long front matter', () => model.withDecisionId(`${head}id: "0002"\n---\n`, '0003'))
  fast('withDecisionId, no closing fence', () => model.withDecisionId(head, '0003'))
  fast('authorSlug, long name', () => model.authorSlug(rep('a- ', '!')))
})
