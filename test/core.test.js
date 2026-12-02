import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse, stringify } from '../src/frontmatter.js'
import { fingerprint, normalize, similarity, slugify } from '../src/util.js'
import { claudeProjectKey, findRoot } from '../src/paths.js'
import { DEFAULTS, loadConfig } from '../src/config.js'
import { parseArgs } from '../src/cli.js'

test('front matter round trip keeps keys, lists and types', () => {
  const src = `---
id: use-pnpm
title: "Use pnpm: not npm"
status: approved
scope: ["**", "src/a b/**"]
seen: 2
draft: false
expires: null
authors:
  - alice
  - bob
custom: keep me # trailing comment
---
Body line.
`
  const { data, body, hasFrontMatter } = parse(src)
  assert.equal(hasFrontMatter, true)
  assert.equal(data.title, 'Use pnpm: not npm')
  assert.deepEqual(data.scope, ['**', 'src/a b/**'])
  assert.equal(data.seen, 2)
  assert.equal(data.draft, false)
  assert.equal(data.expires, null)
  assert.deepEqual(data.authors, ['alice', 'bob'])
  assert.equal(data.custom, 'keep me')
  assert.equal(body, 'Body line.\n')
  const again = parse(stringify(data, body))
  assert.deepEqual(again.data, data)
  assert.equal(again.body, body)
})

test('decision ids with leading zeros stay strings', () => {
  const { data } = parse('---\nid: "0003"\nnum: 0007\n---\n')
  assert.equal(data.id, '0003')
  assert.equal(data.num, '0007')
  assert.equal(parse(stringify({ id: '0003' }, '')).data.id, '0003')
})

test('stringify quotes values strict YAML would misread', () => {
  const out = stringify({ scope: ['**', 'src/**'], owner: '@platform', home: '~/x', flag: 'yes', n: '1.5', c: 'a #b', d: '-x' }, '')
  assert.match(out, /scope: \["\*\*", src\/\*\*\]/)
  assert.match(out, /owner: "@platform"/)
  assert.match(out, /home: "~\/x"/)
  assert.match(out, /flag: "yes"/)
  assert.match(out, /n: "1\.5"/)
  assert.match(out, /c: "a #b"/)
  assert.match(out, /d: "-x"/)
  assert.deepEqual(parse(out).data, { scope: ['**', 'src/**'], owner: '@platform', home: '~/x', flag: 'yes', n: '1.5', c: 'a #b', d: '-x' })
})

test('no front matter returns the whole text as body', () => {
  const { data, body, hasFrontMatter } = parse('# Title\ntext')
  assert.equal(hasFrontMatter, false)
  assert.deepEqual(data, {})
  assert.equal(body, '# Title\ntext')
})

test('normalize, fingerprint, similarity, slugify', () => {
  assert.equal(normalize('  **Use** `pnpm`, NOT npm! '), 'use pnpm not npm')
  assert.equal(fingerprint('Use pnpm', 'not npm'), fingerprint('use PNPM', 'not npm.'))
  assert.ok(similarity('Always use pnpm for installs', 'Use pnpm for all installs always') >= 0.6)
  assert.ok(similarity('Use pnpm', 'Deploy on Fridays') < 0.2)
  assert.equal(slugify('Use pnpm, not npm!'), 'use-pnpm-not-npm')
  assert.equal(slugify('Příliš žluťoučký kůň'), 'prilis-zlutoucky-kun')
})

test('findRoot walks up to .git; claudeProjectKey matches Claude Code', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agentlore-core-')))
  mkdirSync(join(dir, '.git'))
  mkdirSync(join(dir, 'a', 'b'), { recursive: true })
  assert.equal(findRoot(join(dir, 'a', 'b')), dir)
  assert.equal(claudeProjectKey('/Users/a/p/my_app.v2'), '-Users-a-p-my-app-v2')
})

test('config defaults merge', () => {
  const cfg = loadConfig('')
  assert.deepEqual(cfg.targets, DEFAULTS.targets)
  assert.equal(cfg.promote.minIntervalHours, 24)
})

test('parseArgs handles value flags and booleans', () => {
  const { flags, positional } = parseArgs(['compile', '--check', '--cwd', '/x', '--json'])
  assert.deepEqual(positional, ['compile'])
  assert.equal(flags.check, true)
  assert.equal(flags.cwd, '/x')
  assert.equal(flags.json, true)
})
