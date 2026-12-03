// Scrubber regression tests: the cases an adversarial review found leaking, generated deterministically, and the
// false positives that must stay clean. Secret-shaped strings are built at runtime so no such literal sits in the repo.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'agentlore-scrub-')))
process.env.HOME = join(sandbox, 'home')

const { scrub, MAX_SCRUB_CHARS, secretKey, isSecretRun } = await import('../src/scrub.js')
const { maskBenign, secretLines } = await import('../src/checks/secrets.js')

// Deterministic PRNG (xorshift32), so every run tests the same 200 tokens per case.
function prng(seed) {
  let s = seed >>> 0 || 1
  return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296 }
}
const HEX = '0123456789abcdef'
const B62 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'
/** @param {() => number} r @param {string} alphabet @param {number} n */
const pick = (r, alphabet, n) => Array.from({ length: n }, () => alphabet[Math.floor(r() * alphabet.length)]).join('')

/** Leaks of `secret` in 200 generated cases: no redaction, or 8+ chars of it survive. */
function leaks(seed, make) {
  const r = prng(seed)
  const out = []
  for (let i = 0; i < 200; i++) {
    const { text, secret } = make(r)
    const s = scrub(`Use ${text} for the staging deploy.`)
    if (!s.redactions || s.text.includes(secret.slice(-8)) || s.text.includes(secret.slice(0, 8))) out.push(text)
  }
  return out
}

const TOKENS = {
  'hex keys, 32 chars': (r) => pick(r, HEX, 32),
  'hex keys, 40 chars': (r) => pick(r, HEX, 40),
  'Hugging Face (hf_ + 34 letters)': (r) => 'hf' + '_' + pick(r, LETTERS, 34),
  'DigitalOcean (dop_v1_ + 64 hex)': (r) => ['dop', 'v1', pick(r, HEX, 64)].join('_'),
  'Mailgun (key- + 32 hex)': (r) => 'key' + '-' + pick(r, HEX, 32),
  'Twilio (SK + 32 hex)': (r) => 'S' + 'K' + pick(r, HEX, 32),
  'AWS-style secret (40 base64)': (r) => pick(r, B62 + '+/', 40),
  'AWS-style secret with two or more slashes': (r) => {
    for (;;) { const t = pick(r, B62 + '+/', 40); if ((t.match(/\//g) || []).length >= 2) return t }
  },
  'Stripe live secret': (r) => ['sk', 'live', pick(r, B62, 24)].join('_'),
  'Stripe restricted': (r) => ['rk', 'live', pick(r, B62, 24)].join('_'),
  'Stripe publishable': (r) => ['pk', 'live', pick(r, B62, 24)].join('_'),
  'Slack refresh (xoxe)': (r) => 'xox' + 'e.xoxp-1-' + pick(r, B62, 40),
  'Slack refresh (xoxe-1)': (r) => 'xox' + 'e-1-' + pick(r, B62, 40),
  'Google OAuth (ya29.)': (r) => 'ya' + '29.' + pick(r, B62 + '_-', 60),
}
for (const [name, gen] of Object.entries(TOKENS)) {
  test(`scrub: no leaks over 200 generated tokens: ${name}`, () => {
    const seed = [...name].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7)
    assert.deepEqual(leaks(seed, (r) => { const t = gen(r); return { text: t, secret: t } }), [])
  })
}

const ASSIGNMENTS = {
  'export DB_PASSWORD=': (v) => `export DB_PASSWORD=${v}`,
  'STRIPE_SECRET=': (v) => `STRIPE_SECRET=${v}`,
  'GITHUB_TOKEN=': (v) => `GITHUB_TOKEN=${v}`,
  'oauth_token = ': (v) => `oauth_token = ${v}`,
  'JSON password': (v) => `{"password": "${v}"}`,
  'JSON apiKey': (v) => `{"apiKey": "${v}"}`,
  'JSON api_key, single quotes': (v) => `{'api_key': '${v}'}`,
  'YAML password': (v) => `password: ${v}`,
  'YAML client_secret, quoted': (v) => `client_secret: "${v}"`,
  'TOML password': (v) => `password = "${v}"`,
  'TOML passphrase with spaces': (v) => `passphrase = "${v} and more words"`,
  'markdown **Password:**': (v) => `**Password:** ${v}`,
  'flag --password=': (v) => `--password=${v}`,
  'DB_PASS=': (v) => `DB_PASS=${v}`,
  'KEY=': (v) => `KEY=${v}`,
  'AWS_SECRET_ACCESS_KEY=': (v) => `AWS_SECRET_ACCESS_KEY=${v}`,
  'x-api-key header': (v) => `x-api-key: ${v}`,
  'query string ?token=': (v) => `https://api.example.com/v1/hook?token=${v}&x=1`,
  'Azure AccountKey=': (v) => `DefaultEndpointsProtocol=https;AccountName=acct;AccountKey=${v}==;EndpointSuffix=core.windows.net`,
  'Azure SAS sig=': (v) => `https://acct.blob.core.windows.net/c/f?sv=2022-11-02&sig=${v}%3D`,
}
for (const [name, make] of Object.entries(ASSIGNMENTS)) {
  test(`scrub: keyword assignments are redacted: ${name}`, () => {
    const seed = [...name].reduce((h, c) => (h * 33 + c.charCodeAt(0)) >>> 0, 11)
    // Human-made passwords too: a word, digits, mixed case (Hunter2Hunter2-style).
    assert.deepEqual(leaks(seed, (r) => {
      const v = pick(r, LETTERS, 6) + pick(r, '0123456789', 2) + pick(r, LETTERS, 6) + pick(r, B62, 4)
      return { text: make(v), secret: v }
    }), [])
  })
}

test('scrub: service account JSON private_key, whole or cut off', () => {
  const body = pick(prng(5), B62 + '+/', 64)
  const whole = scrub(`{"type": "service_account", "private_key": "-----BEGIN PRIVATE KEY-----\\n${body}\\n-----END PRIVATE KEY-----\\n", "client_email": "x"}`)
  assert.doesNotMatch(whole.text, new RegExp(body.slice(0, 12).replace(/[+/]/g, '.')))
  assert.match(whole.text, /"private_key": "\[redacted\]"/)
  assert.match(whole.text, /"type": "service_account"/)
  const cut = scrub(`{"private_key": "MIIEv${body}`)
  assert.ok(!cut.text.includes(body.slice(-12)))
  const pgp = scrub(`-----BEGIN PGP PRIVATE KEY BLOCK-----\n${body}\n-----END PGP PRIVATE KEY BLOCK-----`)
  assert.equal(pgp.text, '[redacted]')
})

test('scrub: emails with underscores and connection strings with a password', () => {
  const s = scrub('Write to first_last@example.com and connect to redis://:hunter2hunter2@cache.internal:6379/0.')
  assert.doesNotMatch(s.text, /first_last|hunter2/)
  assert.match(s.text, /\[email\]/)
  // A connection string without credentials is a host name, not a secret.
  assert.equal(scrub('Tests use postgres://localhost:5432/app_test.').redactions, 0)
})

// Passwords on command lines, Slack webhook URLs and secrets written as prose. Values are generated: a word, digits,
// mixed case (Hunter2Hunter2-style), as people choose them.
/** @param {() => number} r */
const human = (r) => pick(r, LETTERS, 6) + pick(r, '0123456789', 2) + pick(r, LETTERS, 6) + pick(r, B62, 4)
const LOWER = 'abcdefghijklmnopqrstuvwxyz'
const FORMS = {
  'curl -u user:pass': (r) => { const v = human(r); return { text: `curl -s -u deploy:${v} https://api.example.com/v1/items`, secret: v } },
  'curl -uuser:pass': (r) => { const v = human(r); return { text: `curl -udeploy:${v} https://api.example.com`, secret: v } },
  'curl -u "user:pass"': (r) => { const v = human(r); return { text: `curl -u "deploy:${v}" https://api.example.com`, secret: v } },
  'curl --user user:pass': (r) => { const v = human(r); return { text: `curl --user deploy:${v} https://api.example.com`, secret: v } },
  'curl --user=user:pass': (r) => { const v = human(r); return { text: `curl --user='deploy:${v}' https://api.example.com`, secret: v } },
  'mysql -pPASS': (r) => { const v = human(r); return { text: `mysql -h db -u app -p${v} app_db`, secret: v } },
  "mysql -p'PASS'": (r) => { const v = human(r); return { text: `mysql -uapp -p'${v}' app_db`, secret: v } },
  'mysqldump -p"PASS"': (r) => { const v = human(r); return { text: `docker exec db mysqldump -u root -p"${v}" app_db > dump.sql`, secret: v } },
  'Slack webhook URL': (r) => {
    const v = pick(r, B62, 24)
    return { text: `https://hooks.slack.com/services/T${pick(r, '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ', 8)}/B${pick(r, '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ', 10)}/${v}`, secret: v }
  },
  '"password is X"': (r) => { const v = human(r); return { text: `the staging password is ${v}`, secret: v } },
  '"the token is X"': (r) => { const v = human(r); return { text: `the token is ${v}.`, secret: v } },
  '"the API key for staging is set to X"': (r) => { const v = human(r); return { text: `the API key for staging is set to ${v}`, secret: v } },
  '"the password is `X`"': (r) => { const v = pick(r, LOWER, 10); return { text: `the password is \`${v}\``, secret: v } },
  '"passphrase: two words"': (r) => {
    const v = `${pick(r, LOWER, 6)} ${pick(r, LOWER, 7)}`
    return { text: `passphrase: ${v}`, secret: v }
  },
  '"the passphrase is three words"': (r) => {
    const v = `${pick(r, LOWER, 5)} ${pick(r, LOWER, 6)} ${pick(r, LOWER, 5)}`
    return { text: `the passphrase is ${v}, keep it`, secret: v }
  },
}
for (const [name, make] of Object.entries(FORMS)) {
  test(`scrub: no leaks over 200 generated cases: ${name}`, () => {
    const seed = [...name].reduce((h, c) => (h * 37 + c.charCodeAt(0)) >>> 0, 13)
    assert.deepEqual(leaks(seed, make), [])
  })
}

test('scrub: command-line passwords keep the rest of the command; a PIN written as prose is redacted', () => {
  const v = human(prng(31))
  assert.equal(scrub(`curl -u deploy:${v} https://api.example.com`).text, 'curl -u deploy:[redacted] https://api.example.com')
  assert.equal(scrub(`mysql -uroot -p'${v}' app`).text, "mysql -uroot -p'[redacted]' app")
  assert.equal(scrub('The PIN is 4821.').text, 'The PIN is [redacted].')
  assert.equal(scrub(`Passphrase: ${pick(prng(32), LOWER, 6)} ${pick(prng(33), LOWER, 6)}.`).text, 'Passphrase: [redacted].')
})

test('scrub: the reviewer\'s literal cases', () => {
  for (const text of ['export DB_PASSWORD=Hunter2Hunter2', 'STRIPE_SECRET=Hunter2Hunter2', 'GITHUB_TOKEN=Hunter2Hunter2',
    'oauth_token = Hunter2Hunter2', '{"password": "Hunter2Hunter2"}', '{"apiKey": "Hunter2Hunter2"}']) {
    const s = scrub(text)
    assert.ok(s.redactions >= 1, text)
    assert.doesNotMatch(s.text, /Hunter2/, text)
  }
})

const CLEAN = [
  // paths, migration and file names
  'src/payments/ledger.ts', 'migrations/20261201120000_add_ledger_entries', 'src/feature-v2-flags-for-checkout-team',
  'docs/2026-12-01-ledger-rounding-postmortem-notes', 'logs/2026/12/01/service-name-request-handler-3',
  'snapshots/2026-10-22_2026-11-20/labels/summary', 'x402-addon-sdks/typescript/src/index',
  'tests/e2e/checkout-3ds-challenge-flow-spec', 'packages/ui-kit/src/components/Button2Group',
  'app/team/issue/ABC-1234/fix-the-ledger-rounding-bug', 'v2/api/payments/refunds/partial-refund-handler',
  'release-2026-12-03-hotfix-ledger-rounding', 'sizes 1/5K/10K/20K/50K/100K/200K/500K/1M',
  // long identifiers
  'use-the-shared-payments-ledger-service-for-writes', 'AGENTLORE_PROMOTE_MIN_INTERVAL_HOURS_DEFAULT',
  'createPaymentLedgerEntryWithIdempotencyKey', 'feature_flag_new_checkout_flow_2026_rollout',
  'useOAuth2TokenRefreshForCheckoutService', 'handleS3UploadCompletionCallbackForInvoices',
  'ISO8601DateFormatterWithFractionalSeconds', 'use-node-20-and-pnpm-9-for-all-builds-and-tests',
  'TIMEOUT_MS_FOR_THE_LEDGER_SERVICE=30000', 'AWS_KMS_KEY_ARN_FOR_2026_BACKUPS', 'XMLHttpRequestEventTargetPrototype',
  // a public address, not a key
  '0x' + pick(prng(3), HEX, 40),
  // keys and values that are not secrets
  'password: string', 'token: process.env.GITHUB_TOKEN', 'api_key=${API_KEY}', 'token=${{ secrets.NPM_TOKEN }}',
  'Set password=<your-password> locally', 'Key: the cache must be warm', 'Token: rotate it every month',
  'sort_key = created_at', 'primary_key: tenant_id', 'bypass: true', 'max_tokens=4096', 'monkey = banana',
  'token_url=https://auth.example.com/token', 'PASSWORD_FILE=/run/secrets/db', 'credentials: include',
  'Basic authentication-related changes', 'PUBLIC_KEY=ssh-ed25519', 'token=[redacted]',
  // flags that look like passwords but are not, and passwords that are references
  'docker run -u 1000:1000 node:20', 'curl -u "$API_USER:$API_TOKEN" https://api.example.com', 'curl -u deploy: https://x.example',
  'curl -u ${USER}:${TOKEN} https://x.example', 'mysql -u root -p app_db', 'mysql -p"$MYSQL_PWD" app_db',
  'docker run -p3306:3306 mysql:8', 'mkdir -pv build && mysql -u root -p app_db', 'mysql --protocol=tcp --port=3306 app_db',
  'git push -u origin main', 'Slack webhooks look like https://hooks.slack.com/services/... and live in Vault.',
  // prose about a secret, not the secret
  'The token is short-lived.', 'The token is base64url-encoded and HS256-signed.', 'The token is valid for 3600s.',
  'The password is at least 12 characters.', 'The API key is read from $API_KEY.', 'The token is `$GITHUB_TOKEN`.',
  'The token is SHA-256 hashed.', 'The password is argon2id-hashed.', 'The token is 64 hex characters.',
  'The password is stored in 1Password.', 'The passphrase is stored in 1Password.', 'Passphrase: ask the team lead.',
  'The token is a JWT; the secret is in Vault.', 'The access key is AWS-managed.', 'Tokens are UUIDv4 strings.',
  'The token is at https://auth.example.com/token.', 'The password is <your-password>.',
]
test('scrub: paths, file names, long identifiers and harmless assignments stay clean', () => {
  for (const ok of CLEAN) assert.equal(scrub(`Call ${ok} first.`).redactions, 0, ok)
})

test('secretKey: which assignment keys hold secrets', () => {
  for (const k of ['password', 'DB_PASSWORD', 'apiKey', 'API_KEY', 'oauth_token', 'client_secret', 'AccountKey', 'DB_PASS', 'KEY', 'x-api-key', 'credentials'])
    assert.ok(secretKey(k), k)
  for (const k of ['Key', 'key', 'sort_key', 'publicKey', 'bypass', 'max_tokens', 'token_url', 'monkey', 'passkey', 'PWD'])
    assert.ok(!secretKey(k), k)
})

test('isSecretRun: random runs with or without digits; words without digits are identifiers', () => {
  const r = prng(9)
  assert.ok(isSecretRun(pick(r, HEX, 32)))
  assert.ok(isSecretRun('0x' + pick(r, HEX, 64)), 'a 32-byte hex value may be a private key')
  assert.ok(!isSecretRun('0x' + pick(r, HEX, 40)), 'a 20-byte address is public')
  assert.ok(isSecretRun(pick(r, LETTERS, 40)), 'random mixed case without digits')
  assert.ok(!isSecretRun('createPaymentLedgerEntryWithIdempotencyKey'))
  assert.ok(!isSecretRun('use-the-shared-payments-ledger-service-for-writes'))
})

test('scrub: input over the cap is cut at a word boundary, never leaving a partial token', () => {
  const tok = pick(prng(4), B62, 40)
  const head = 'word '.repeat(Math.floor((MAX_SCRUB_CHARS - 10) / 5))
  const s = scrub(`${head}${tok} tail`)
  assert.ok(s.text.length <= MAX_SCRUB_CHARS + 12)
  assert.ok(!s.text.includes(tok.slice(0, 6)), 'no part of the token that straddles the cut survives')
  assert.match(s.text, /\[redacted\]$/)
  assert.ok(s.redactions >= 1)
  assert.equal(scrub('short text').redactions, 0)
})

// ---------- lint: secrets check ----------

test('secrets lint: placeholders and env references do not hide real tokens inside them', () => {
  const r = prng(21)
  const gh = 'gh' + 'p_' + pick(r, B62, 36)
  const aws = 'AK' + 'IA' + pick(r, '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ', 16)
  for (const line of [`token=$${gh}`, `token=\${${gh}}`, `key: <${aws}>`, `token: <${gh}>`, `Use \${{ '${gh}' }} here`,
    `export AWS_KEY=$${aws}`, `os.environ["${gh}"]`, `password=<Hunter2Hunter2>`]) {
    assert.deepEqual(secretLines(line), [1], line)
    assert.ok(scrub(maskBenign(line)).redactions > 0, `masking hid the token: ${line}`)
  }
  // Real placeholders stay clean.
  assert.deepEqual(secretLines(['Read it from token=$GITHUB_TOKEN or api_key=${API_KEY}.', 'Set password=<your-password>.',
    'In workflows use token=${{ secrets.NPM_TOKEN }}.', 'Use process.env.DB_PASSWORD, never a literal.'].join('\n')), [])
})
