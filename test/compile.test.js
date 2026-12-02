import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compile, extractBlock, renderBlock, BEGIN, END } from '../src/compile.js'
import { loadConfig } from '../src/config.js'
import { scrub } from '../src/scrub.js'

function repo() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agentlore-compile-')))
  mkdirSync(join(root, '.git'))
  mkdirSync(join(root, '.agentlore', 'rules'), { recursive: true })
  mkdirSync(join(root, '.agentlore', 'decisions'), { recursive: true })
  writeFileSync(join(root, '.agentlore', 'rules', 'use-pnpm.md'), '---\nid: use-pnpm\ntitle: Use pnpm, not npm\nstatus: approved\nscope: ["**"]\n---\nThe lockfile is pnpm-lock.yaml.\n')
  writeFileSync(join(root, '.agentlore', 'rules', 'money.md'), '---\nid: money\ntitle: Amounts are integers in minor units\nscope: ["src/payments/**"]\n---\nNever use floats for money.\n')
  writeFileSync(join(root, '.agentlore', 'rules', 'draft.md'), '---\nid: draft\ntitle: Not yet\nstatus: proposed\n---\nx\n')
  writeFileSync(join(root, '.agentlore', 'rules', 'old.md'), '---\nid: old\ntitle: Expired rule\nexpires: 2000-01-01\n---\nx\n')
  writeFileSync(join(root, '.agentlore', 'decisions', '0001-ledger.md'), '---\nid: "0001"\ntitle: Payments go through the ledger\nstatus: accepted\n---\n## Context\nx\n## Decision\nAll balance writes go through services/ledger. More text.\n## Consequences\ny\n')
  return root
}

test('renderBlock includes approved, unexpired rules and accepted decisions only', () => {
  const root = repo()
  const { markdown, rules, decisions } = renderBlock(root, loadConfig(root))
  assert.equal(rules, 2)
  assert.equal(decisions, 1)
  assert.match(markdown, /- Use pnpm, not npm\. The lockfile is pnpm-lock\.yaml\./)
  assert.match(markdown, /- \(src\/payments\/\*\*\) Amounts are integers/)
  assert.match(markdown, /- 0001 Payments go through the ledger: All balance writes go through services\/ledger\./)
  assert.doesNotMatch(markdown, /Not yet|Expired rule/)
  // global before scoped
  assert.ok(markdown.indexOf('Use pnpm') < markdown.indexOf('Amounts are'))
})

test('compile preserves content outside markers and is idempotent; --check detects drift', () => {
  const root = repo()
  writeFileSync(join(root, 'CLAUDE.md'), '# My project\n\nHand-written notes stay.\n')
  const cfg = { ...loadConfig(root), targets: ['claude', 'agents', 'cursor', 'copilot', 'windsurf'] }
  const first = compile(root, cfg)
  assert.ok(first.written.includes('CLAUDE.md'))
  const claude = readFileSync(join(root, 'CLAUDE.md'), 'utf8')
  assert.ok(claude.startsWith('# My project\n\nHand-written notes stay.\n'))
  assert.ok(claude.includes(BEGIN) && claude.includes(END))
  assert.match(extractBlock(claude), /Use pnpm/)
  assert.ok(existsSync(join(root, 'AGENTS.md')))
  assert.ok(existsSync(join(root, '.cursor', 'rules', 'agentlore.mdc')))
  assert.ok(existsSync(join(root, '.cursor', 'rules', 'agentlore-src-payments.mdc')))
  assert.match(readFileSync(join(root, '.cursor', 'rules', 'agentlore-src-payments.mdc'), 'utf8'), /globs: src\/payments\/\*\*/)
  assert.ok(existsSync(join(root, '.github', 'copilot-instructions.md')))
  assert.ok(existsSync(join(root, '.windsurf', 'rules', 'agentlore.md')))
  const second = compile(root, cfg)
  assert.deepEqual(second.written, [])
  writeFileSync(join(root, '.agentlore', 'rules', 'new.md'), '---\nid: new\ntitle: Run tests before pushing\n---\n')
  const check = compile(root, cfg, { check: true })
  assert.ok(check.outOfDate.includes('CLAUDE.md'))
  assert.deepEqual(check.written, [])
  // hand edits around the block survive a recompile
  writeFileSync(join(root, 'CLAUDE.md'), readFileSync(join(root, 'CLAUDE.md'), 'utf8') + '\nTrailing note.\n')
  compile(root, cfg)
  assert.ok(readFileSync(join(root, 'CLAUDE.md'), 'utf8').endsWith('Trailing note.\n'))
})

test('stale scoped cursor files are removed', () => {
  const root = repo()
  const cfg = { ...loadConfig(root), targets: ['cursor'] }
  compile(root, cfg)
  writeFileSync(join(root, '.agentlore', 'rules', 'money.md'), '---\nid: money\ntitle: Amounts are integers\nstatus: proposed\n---\n')
  compile(root, cfg)
  assert.equal(existsSync(join(root, '.cursor', 'rules', 'agentlore-src-payments.mdc')), false)
})

test('over-budget block warns', () => {
  const root = repo()
  const r = compile(root, { ...loadConfig(root), budget: { maxLines: 3 } }, { check: true })
  assert.equal(r.warnings.length, 1)
})

test('scrub removes secrets, emails and home paths', () => {
  const s = scrub('Use DATABASE_URL=postgres://app:hunter2@db.internal:5432/app and token=abcd1234efgh, key sk-ant-api03-AbCdEfGhIjKlMnOpQrStUv, mail me at a.b@example.com, file /Users/alice/proj/x.ts, ghp_abcdefghijklmnopqrstuvwxyz0123456789')
  assert.doesNotMatch(s.text, /hunter2|abcd1234efgh|sk-ant|a\.b@example|alice|ghp_/)
  assert.ok(s.redactions >= 5)
  assert.equal(scrub('Use pnpm, not npm. See src/payments/ledger.ts.').redactions, 0)
})

test('scrub leaves long identifiers alone but catches random tokens', () => {
  for (const ok of ['use-the-shared-payments-ledger-service-for-writes', 'AGENTLORE_PROMOTE_MIN_INTERVAL_HOURS_DEFAULT', 'createPaymentLedgerEntryWithIdempotencyKey', 'feature_flag_new_checkout_flow_2026_rollout']) {
    assert.equal(scrub(`Call ${ok} first.`).redactions, 0, ok)
  }
  assert.ok(scrub('key Zq8Lk2PwX9vNm4TrB7cYh3JsD6fGa1Ue0').redactions >= 1)
  assert.ok(scrub('hex 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08').redactions >= 1)
})
