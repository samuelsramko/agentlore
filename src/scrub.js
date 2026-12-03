// Removes secrets and personal data from a learning before it leaves the machine. See SPEC.md "Scrubbing".
//
// Every pattern runs in linear time. A pattern that scans an unbounded run either starts only where that run
// starts (a lookbehind on the run's own characters), has a bounded quantifier, or succeeds once it has scanned
// the run, so no run is rescanned from each of its characters. Text over MAX_SCRUB_CHARS is cut before scanning.
import { home } from './paths.js'

const R = '[redacted]'

/** Longest text scanned; the rest is dropped and counts as one redaction. Candidates over 600 chars are dropped anyway. */
export const MAX_SCRUB_CHARS = 8 * 1024

// Known token formats. Each starts where no letter or digit precedes it and needs no check after its run.
const VENDOR = new RegExp('(?<![A-Za-z0-9])(?:' + [
  'sk-ant-[A-Za-z0-9_-]{10,}',
  'sk-[A-Za-z0-9_-]{16,}', // OpenAI and others
  'gh[pousr]_[A-Za-z0-9]{20,}', // GitHub
  'github_pat_[A-Za-z0-9_]{20,}',
  'xox(?:[abeoprs]|e\\.xox[abeoprs])-[A-Za-z0-9-]{10,}', // Slack; xoxe = refresh tokens
  '(?:AKIA|ASIA)[0-9A-Z]{16}', // AWS access key ids
  'AIza[0-9A-Za-z_-]{30,}', // Google API keys
  'ya29\\.[0-9A-Za-z_-]{20,}', // Google OAuth access tokens
  'glpat-[A-Za-z0-9_-]{16,}', // GitLab
  'npm_[A-Za-z0-9]{30,}',
  'shp(?:at|ss|ca|pa)_[A-Fa-f0-9]{32}', // Shopify
  'sq0(?:atp|csp)-[A-Za-z0-9_-]{20,}', // Square
  'hf_[A-Za-z0-9]{30,}', // Hugging Face
  'do[opr]_v1_[a-f0-9]{64}', // DigitalOcean
  'key-[a-f0-9]{32}', // Mailgun
  'SK[0-9a-fA-F]{32}(?![A-Za-z0-9])', // Twilio API keys
  '(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{10,}', // Stripe secret and restricted keys
  'pk_live_[A-Za-z0-9]{10,}', // Stripe live publishable keys
].join('|') + ')', 'g')

/** @type {Array<[RegExp, string]>} order matters: specific before generic */
const PATTERNS = [
  // Service account JSON ("private_key": "-----BEGIN ...\n...") up to its closing quote, or the end of the line.
  [/(["'])private_key\1([ \t]*:[ \t]*)(["'])(?:(?!\3)[^\\\n]|\\.)*(?:\3|(?=\n)|$)/g, `$1private_key$1$2$3${R}$3`],
  [/-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----|$)/g, R],
  [/\b[a-z][a-z0-9+.-]{0,40}:\/\/[^\s/:@]*:[^\s/@]+@[^\s'"]+/gi, R], // URL with user:password
  [/\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqps?|mssql):\/\/[^\s/@'"]*@[^\s'"]*/gi, R],
  [/(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, R], // JWT
  [VENDOR, R],
  // Slack incoming webhook and workflow URLs: the path is the credential (its last part is too short for TOKEN).
  [/(?<![A-Za-z0-9.-])(?:https?:\/\/)?hooks\.slack\.com\/(?:services|workflows|triggers)\/[A-Za-z0-9]+\/[A-Za-z0-9_/-]+/gi, R],
  [/(?<![A-Za-z0-9])((?:Account|SharedAccess)Key=)[^;\s"'&]{8,}/g, `$1${R}`], // Azure connection strings
  [/(?<![A-Za-z0-9])(sig=)[A-Za-z0-9%+/=_-]{16,}/g, `$1${R}`], // Azure SAS signatures
]

const BEARER = /\b(Bearer|Basic)[ \t]+([A-Za-z0-9._~+/=-]{12,})/g

// The `key =` / `key:` head of an assignment in env, shell, JSON, YAML, TOML and markdown ("**Password:** x") form.
// Keys start where no key character precedes them. The value is read in code, and only after a secret key, so a
// harmless key never swallows the text after it (`https:` before `//host/?token=...`) and no value is scanned twice.
const ASSIGN = /(?<![A-Za-z0-9_.$-])(["'`]?)(-{0,2}[A-Za-z][A-Za-z0-9_.-]{0,63})\1(?:\*\*|__)?[ \t]*[:=](?:\*\*|__)?[ \t]*/g
const VALUE_END = new Set([' ', '\t', '\n', '\r', '\f', '\v', '"', "'", '`', ',', ';'])

// A key is secret when its last word is one of these ...
const SECRET_WORDS = new Set(['password', 'passwd', 'passphrase', 'secret', 'token', 'credential', 'credentials',
  'apikey', 'privatekey', 'secretkey', 'accesskey', 'auth'])
// ... or is key/pass/pwd after any word but these (sort_key, primary key, PUBLIC_KEY, bypass are not secrets).
// Alone, key/pass/pwd only count in SCREAMING_CASE (KEY=..., but not "Key: the cache must be warm").
const AMBIGUOUS_WORDS = new Set(['key', 'pass', 'pwd'])
const BENIGN_QUALIFIERS = new Set(('sort primary partition foreign cache idempotency unique composite compound natural ' +
  'surrogate candidate hash range row lookup index map dict object react dedup dedupe group join cluster routing shard ' +
  'public pub publishable hot short keyboard translation i18n label field column attribute attr prop property config ' +
  'setting settings registry cursor page pagination next sequence by sur com over tres first second third last single ' +
  'multi dry full one two render build test lint compile file path s3 bucket env').split(' '))

// Whole values that are references or placeholders. None can contain `=` or `:`, so skipping such a value
// cannot hide another assignment.
const BENIGN_VALUE = new RegExp('^(?:' + [
  '\\$\\{\\{[^{}=:]*\\}\\}', // ${{secrets.X}}
  '\\$\\{?[A-Z_][A-Z0-9_]*\\}?', // $VAR, ${VAR}
  '%[A-Z_][A-Z0-9_]*%',
  '(?:process\\.env|import\\.meta\\.env|os\\.environ|ENV)\\.[A-Za-z_][A-Za-z0-9_]*',
  '(?:os\\.environ|ENV)\\[[^\\]=:]*\\]',
  '(?:os\\.getenv|os\\.environ\\.get|ENV\\.fetch)\\([^)=:]*\\)',
  'secrets\\.[A-Za-z_][A-Za-z0-9_]*',
  '<[A-Za-z][A-Za-z _.-]{0,60}>', // <your-token>
  '\\{\\{[^{}=:]*\\}\\}',
  'x{3,}', 'X{3,}', '\\*{3,}', '\\.{3,}', '…',
  '\\[(?:redacted|email)\\][.)\\]]*',
  '(?:your|my)[-_][A-Za-z_-]*',
  '(?:~|\\.{1,2})?/[A-Za-z0-9_./~-]*', // a path
].join('|') + ')$')
const PLACEHOLDER_VALUES = new Set(('true false null none nil undefined string str number int integer bool boolean any ' +
  'object unknown required optional include omit same-origin changeme example dummy placeholder redacted secret ' +
  'password todo tbd empty env auto default enabled disabled yes no on off').split(' '))

const EMAIL = /(?<![\w.%+-])[\w.%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g
const TOKEN = /(?<![A-Za-z0-9_+/=-])[A-Za-z0-9_+/=-]{32,}/g
const PARTS = /[A-Z]+(?![a-z])|[A-Z]?[a-z]+|[0-9]+/g

/** Lowercase words of a key name: snake, kebab, dotted and camelCase. @param {string} key */
function keyWords(key) {
  return key.replace(/^-+/, '').split(/[_.-]+|(?<=[a-z0-9])(?=[A-Z])/).filter(Boolean).map((w) => w.toLowerCase())
}

/** True when an assignment to this key holds a secret. @param {string} key */
export function secretKey(key) {
  const words = keyWords(key)
  const last = words[words.length - 1] || ''
  if (SECRET_WORDS.has(last)) return true
  if (!AMBIGUOUS_WORDS.has(last)) return false
  if (words.length > 1) return !BENIGN_QUALIFIERS.has(words[words.length - 2])
  // Alone, KEY= and PASS= in SCREAMING_CASE (PWD= is the shell's working directory).
  return last !== 'pwd' && /^[A-Z]+$/.test(key.replace(/^-+/, ''))
}

/** True for values that are references or placeholders, not secrets ("<your-token>." in a sentence too). @param {string} v */
function benignValue(v) {
  let end = v.length
  while (end > 0 && '.)!?'.includes(v[end - 1])) end--
  const w = v.slice(0, end)
  return w.length < 4 || PLACEHOLDER_VALUES.has(w.toLowerCase()) || BENIGN_VALUE.test(w)
}

// Common words without a vowel, so paths like src/pkg/cfg read as words.
const NO_VOWEL_WORDS = new Set(('src pnpm npm sdk sdks cfg ctx pkg pkgs tmp msg msgs btn dst cwd pwd sql dns rpc grpc ' +
  'http https xml css scss svg png jpg gif cdn ssh gpg tls ssl jwt mcp cli lts std cmd crm cms kms rds sqs sns dlq ' +
  'ttl dll rgb hsl tsx jsx mjs cjs mdx yml ddl dml nfs smtp html pdf csv').split(' '))

/**
 * A part of an identifier that reads as a word: 3+ letters with a vowel (or a known abbreviation like src).
 * All-caps parts are words only in an all-caps segment (SCREAMING_SNAKE); in mixed case they are acronyms
 * at best (HTTP in parseHTTPResponse), and in random strings they are noise.
 * @param {string} p @param {boolean} capsSegment
 */
function isWord(p, capsSegment) {
  if (p.length < 3 || /[^A-Za-z]/.test(p)) return false
  if (!capsSegment && !/[a-z]/.test(p)) return false
  return /[aeiouy]/i.test(p) || NO_VOWEL_WORDS.has(p.toLowerCase())
}

/** Letter parts, word parts, digit chars and letter/digit switches of one segment. @param {string} seg */
function segmentStats(seg) {
  const s = { parts: 0, letterParts: 0, words: 0, digits: 0, switches: 0, chars: seg.length }
  const caps = !/[a-z]/.test(seg)
  let prevDigit = null
  for (const p of seg.match(PARTS) || []) {
    const digit = p.charCodeAt(0) <= 57
    s.parts++
    if (digit) s.digits += p.length
    else { s.letterParts++; if (isWord(p, caps)) s.words++ }
    if (prevDigit !== null && prevDigit !== digit) s.switches++
    prevDigit = digit
  }
  return s
}

/**
 * Words, not randomness: most letter parts are words, digits are a minority, and letters and digits rarely
 * alternate (a random base36 or hex string switches every few characters; x402, e2e and OAuth2 switch once or twice).
 * @param {ReturnType<typeof segmentStats>} s
 */
const mostlyWords = (s) => s.words > 0 && s.words * 2 > s.letterParts && s.digits * 2 <= s.chars &&
  (s.switches <= 2 || s.switches * 8 <= s.chars)

/**
 * True when a long run is a path, file name or identifier made of real words: at least 3 segments between
 * separators (/ _ - + =), most of them words (src/feature-v2-flags, 20261201120000_add_ledger_entries; number
 * segments are neutral), and no segment that is itself a random blob (a key or hash inside a path). A run with
 * fewer separators passes only as a camelCase name of words with at most one number (useOAuth2TokenRefresh...).
 * @param {string} tok
 */
function isWordy(tok) {
  const segs = tok.split(/[/_+=-]+/).filter(Boolean)
  const all = { parts: 0, letterParts: 0, words: 0, digits: 0, switches: 0, chars: 0 }
  let wordSegs = 0
  let neutral = 0
  for (const seg of segs) {
    const s = segmentStats(seg)
    for (const k of /** @type {Array<keyof typeof all>} */ (Object.keys(all))) all[k] += s[k]
    // numbers, sizes and tiny segments (2026, 10K, v2, x402, ui) say nothing either way
    if (!s.letterParts || seg.length <= 2 || (s.digits && seg.length <= 5 && s.switches <= 2)) neutral++
    else if (mostlyWords(s)) wordSegs++
    else if (seg.length >= 12 && s.digits) return false
  }
  if (segs.length >= 3 && neutral === segs.length) return true // a list of numbers: 2026/12/01, 5K/10K/50K
  if (all.digits * 2 > all.chars) return false
  if (segs.length >= 3) return wordSegs * 2 > segs.length - neutral
  return all.parts >= 5 && all.switches <= 2 && wordSegs === segs.length - neutral && mostlyWords(all)
}

/**
 * A run of 32+ token characters is a secret when it mixes letters and digits and is not made of words.
 * Without digits it is an identifier (kebab, snake, camel case), unless a long mixed-case segment flips case
 * every couple of letters like random base62 does (camelCase words average five letters or more).
 * @param {string} tok
 */
export function isSecretRun(tok) {
  if (!/[A-Za-z]/.test(tok)) return false
  if (/^0x[0-9a-fA-F]{40}$/.test(tok)) return false // an Ethereum address is public; 0x + 64 hex (a private key) is not exempt
  if (/[0-9]/.test(tok)) return !isWordy(tok)
  return tok.split(/[/_+=-]+/).some((seg) => {
    if (seg.length < 16 || !/[a-z]/.test(seg) || !/[A-Z]/.test(seg)) return false
    const s = segmentStats(seg)
    return s.letterParts * 3 > seg.length && s.words * 2 <= s.letterParts
  })
}

/** True when the text contains a known token format (GitHub, AWS, Slack, Stripe...). @param {string} text */
export function hasVendorToken(text) {
  VENDOR.lastIndex = 0
  const hit = VENDOR.test(String(text ?? ''))
  VENDOR.lastIndex = 0
  return hit
}

/**
 * The value after an assignment head at `start`: a quoted string up to its closing quote on the same line, or a
 * bare run up to whitespace, a quote, comma or semicolon (also after an opening quote that never closes).
 * @param {string} s @param {number} start @returns {{ value: string, from: number, to: number, quote: string }}
 */
function readValue(s, start) {
  const q = s[start]
  if (q === '"' || q === "'" || q === '`') {
    let i = start + 1
    while (i < s.length && s[i] !== q && s[i] !== '\n') i++
    if (s[i] === q) return { value: s.slice(start + 1, i), from: start + 1, to: i, quote: q }
    start++
  }
  let i = start
  while (i < s.length && !VALUE_END.has(s[i])) i++
  return { value: s.slice(start, i), from: start, to: i, quote: '' }
}

/** Redacts the values of secret assignments. @param {string} s @returns {{ text: string, count: number }} */
function redactAssignments(s) {
  let out = ''
  let at = 0
  let count = 0
  ASSIGN.lastIndex = 0
  for (let m; (m = ASSIGN.exec(s));) {
    const key = m[2]
    if (!secretKey(key)) continue // scanning goes on right after the head, inside what follows
    const head = m.index + m[0].length
    const v = readValue(s, head)
    ASSIGN.lastIndex = Math.max(head, v.to)
    if (!v.value || benignValue(v.value)) continue
    // "Token: rotate it monthly" is a sentence: a one-word label, a colon, then plain words.
    if (!v.quote && /^[A-Za-z][a-z]*$/.test(key) && m[0].includes(':') && /^[A-Za-z][a-z]*$/.test(v.value) &&
      /^ +[A-Za-z]/.test(s.slice(v.to, v.to + 8))) continue
    out += s.slice(at, v.from) + R
    at = v.to
    count++
  }
  return { text: count ? out + s.slice(at) : s, count }
}

// Passwords in command-line flags: `curl -u user:pass` (also -uuser:pass, --user user:pass, --user=user:pass) and the
// MySQL and MariaDB clients' `-pPASS` / `-p'PASS'` (with a space after -p the client prompts instead). A flag counts
// only after its program name in the same command, a run without a line break, |, ; or &: so `docker run -u 1000:1000`,
// `docker run -p3306:3306 mysql` and `mkdir -pv` stay as they are.
const COMMAND = /[^\n|;&]+/g
const CURL = /(?<![\w.-])curl(?![\w-])/
const CURL_USER = /(?<![\w-])(?:-u[ \t]*|--user(?:[ \t]+|=))(?=\S)/g
const MYSQL = /(?<![\w.-])(?:mysql|mysqldump|mysqladmin|mysqlimport|mysqlcheck|mysqlsh|mariadb|mariadb-dump|mariadb-admin)(?![\w-])/
const MYSQL_PASS = /(?<![\w-])-p(?=\S)/g

/** True for a flag value that is a reference or a placeholder ($DB_PASS, "${TOKEN}", <password>, password). @param {string} v */
const flagReference = (v) => !v || BENIGN_VALUE.test(v) || PLACEHOLDER_VALUES.has(v.toLowerCase())

/**
 * Redacts the password of each matching flag in one command. `pick` returns the part of the flag value to redact as
 * [from, to] offsets into the value, or null.
 * @param {string} cmd @param {RegExp} flag @param {number} after the flag must start at or after this index
 * @param {(value: string) => [number, number] | null} pick
 * @returns {{ text: string, count: number }}
 */
function redactFlags(cmd, flag, after, pick) {
  let out = ''
  let at = 0
  let count = 0
  flag.lastIndex = after
  for (let m; (m = flag.exec(cmd));) {
    const v = readValue(cmd, m.index + m[0].length)
    flag.lastIndex = Math.max(flag.lastIndex, v.to)
    const span = pick(v.value)
    if (!span) continue
    out += cmd.slice(at, v.from + span[0]) + R
    at = v.from + span[1]
    count++
  }
  return { text: count ? out + cmd.slice(at) : cmd, count }
}

/** Redacts passwords given to curl and the MySQL clients on the command line. @param {string} s @returns {{ text: string, count: number }} */
function redactCommands(s) {
  let count = 0
  const text = s.replace(COMMAND, (cmd) => {
    const curl = CURL.exec(cmd)
    if (curl) {
      const r = redactFlags(cmd, CURL_USER, curl.index, (v) => {
        const colon = v.indexOf(':')
        return colon === -1 || flagReference(v.slice(colon + 1)) ? null : [colon + 1, v.length]
      })
      cmd = r.text
      count += r.count
    }
    const mysql = MYSQL.exec(cmd)
    if (mysql) {
      const r = redactFlags(cmd, MYSQL_PASS, mysql.index, (v) => (flagReference(v) ? null : [0, v.length]))
      cmd = r.text
      count += r.count
    }
    return cmd
  })
  return { text, count }
}

// A secret written as prose: "the password is Hunter2Hunter2", "the staging token is `...`", "the PIN is 4821",
// "passphrase: correct horse battery". Most such sentences describe a secret instead ("the token is short-lived",
// "the password is stored in 1Password", "the API key is read from $API_KEY"), so an unquoted value counts only when
// it mixes letters with digits or symbols and is not a technical term (base64url-encoded, HS256, SHA-256, 30s). A
// passphrase is the rest of the clause, unless that starts like a description ("passphrase: ask the team lead").
const PHRASE = /(?<![A-Za-z0-9])(pass[ -]?phrase|password|passwd|passcode|pin|token|secret|api[ _-]?key|access[ _-]?key|secret[ _-]?key)s?(?:[ \t]+(?:for|of|on)[ \t]+[^\s,;:]{1,60})?(?:[ \t]+(?:is|was|are|were|equals)[ \t]+(?:(?:(?:set|changed|reset|updated)[ \t]+to|now|still|currently|actually|literally)[ \t]+)?|[ \t]*:[ \t]*)/gi
const TECH = /^(?:base(?:16|32|36|58|62|64)(?:url)?|sha\d{1,3}|md[45]|utf\d{1,2}(?:mb\d)?|[hrpe]s\d{3}|aes\d{0,3}|x509|x25519|ed25519|p\d{3}|argon2(?:id|i|d)?|pbkdf2|oauth\d?|https?\d?|ipv[46]|uuid(?:v\d)?|s3|ec2|k8s|i18n|l10n|e2e|\d+fa|v\d+|\d+(?:ms|[smhdwkbx%]|kb|mb|gb|tb|px|bits?|bytes?|chars?|hex|digits?)?)$/i
const PROSE_START = new Set(('a an the this that it its your our their my is are was were be been not never always only must ' +
  'should can will may in at on from to by for with via inside under stored kept saved held lives set required optional ' +
  'needed managed generated rotated shared provided given sent read loaded injected passed configured defined documented ' +
  'listed found located available missing empty unset same different unique long short too per see ask use check rotate ' +
  'store keep put change reset expire expires expired encrypted hashed hidden private public none any every each also ' +
  'still now just').split(' '))

/**
 * The rest of the clause from `start`: up to a line break, a quote, or . ; , ! ? before a space (120 chars at most).
 * @param {string} s @param {number} start
 */
function readClause(s, start) {
  let i = start
  while (i < s.length && i - start < 120) {
    const c = s[i]
    if (c === '\n' || c === '"' || c === "'" || c === '`') break
    if ('.;,!?'.includes(c) && (i + 1 >= s.length || /\s/.test(s[i + 1]))) break
    i++
  }
  while (i > start && /\s/.test(s[i - 1])) i--
  return { value: s.slice(start, i), from: start, to: i, quote: '' }
}

/**
 * True when a prose value is a secret. @param {string} key lowercase @param {{ value: string, quote: string }} v
 * @param {boolean} phrase the key is a passphrase and the value the rest of the clause
 */
function proseSecret(key, v, phrase) {
  const w = v.value
  if (!w || benignValue(w)) return false
  if (v.quote) return true
  if (phrase) return !PROSE_START.has(w.split(/\s/)[0].toLowerCase())
  if (/^(?:pin|passcode)s?$/.test(key) && /^\d{4,}$/.test(w)) return true
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(w)) return false // a URL; one with a password is redacted by PATTERNS
  return /[A-Za-z]/.test(w) && /[0-9!@#$%^&*+=~?|]/.test(w) &&
    !w.split(/[-_./:]+/).every((seg) => !seg || /^[A-Za-z]+$/.test(seg) || TECH.test(seg))
}

/** Redacts secrets written as prose. @param {string} s @returns {{ text: string, count: number }} */
function redactPhrases(s) {
  let out = ''
  let at = 0
  let count = 0
  PHRASE.lastIndex = 0
  for (let m; (m = PHRASE.exec(s));) {
    const key = m[1].toLowerCase()
    const phrase = /^pass[ -]?phrase$/.test(key)
    if (!phrase && m[0].includes(':')) continue // `password: x` is an assignment, handled by redactAssignments
    const head = m.index + m[0].length
    let v = phrase && !'"\'`'.includes(s[head] ?? '') ? readClause(s, head) : readValue(s, head)
    if (!v.quote && !phrase) { // a bare value ends before the sentence does
      let to = v.to
      while (to > v.from && '.)!?:'.includes(s[to - 1])) to--
      v = { ...v, value: s.slice(v.from, to), to }
    }
    PHRASE.lastIndex = Math.max(head, v.to)
    if (!proseSecret(key, v, phrase)) continue
    out += s.slice(at, v.from) + R
    at = v.to
    count++
  }
  return { text: count ? out + s.slice(at) : s, count }
}

/** Cuts text to `max` chars without leaving the start of a token at the end. @param {string} s @param {number} max */
function cut(s, max) {
  let i = max
  if (!/\s/.test(s[max] ?? '')) while (i > 0 && !/\s/.test(s[i - 1])) i--
  return s.slice(0, i)
}

/**
 * @param {string} text
 * @param {{ maxChars?: number }} [opts] maxChars: longest text scanned (default MAX_SCRUB_CHARS); the rest is dropped
 * @returns {{ text: string, redactions: number }}
 */
export function scrub(text, opts = {}) {
  let out = String(text ?? '')
  let redactions = 0
  const max = opts.maxChars ?? MAX_SCRUB_CHARS
  if (out.length > max) { out = `${cut(out, max)} ${R}`; redactions++ }
  for (const [re, rep] of PATTERNS) {
    re.lastIndex = 0
    out = out.replace(re, (...m) => { redactions++; return rep.replace(/\$(\d)/g, (_, i) => m[Number(i)] ?? '') })
  }
  out = out.replace(BEARER, (m, kind, tok) => {
    if (!/[0-9+/=]|[a-z][A-Z]/.test(tok)) return m // "Basic authentication-related" is prose
    redactions++
    return `${kind} ${R}`
  })
  for (const step of [redactAssignments, redactCommands, redactPhrases]) {
    const r = step(out)
    out = r.text
    redactions += r.count
  }
  out = out.replace(EMAIL, () => { redactions++; return '[email]' })
  out = out.replace(TOKEN, (m) => {
    if (!isSecretRun(m)) return m
    redactions++
    return R
  })
  const h = home()
  if (h && h.length > 1) out = out.split(h).join('~')
  out = out.replace(/\/(?:Users|home)\/[A-Za-z0-9._-]+/g, '~')
  return { text: out, redactions }
}

/** True when the scrubber would change the text (used by lint). @param {string} text */
export const hasSecrets = (text) => scrub(text).redactions > 0
