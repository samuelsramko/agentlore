// Lint check "conflict" (warning) and the contradiction heuristic that drift reuses.
//
// A text is cut into statements (sentence, then clause). Each statement gets a polarity from cue words
// (positive: always, use, must, do, prefer...; negative: never, not, don't, must not, avoid...) and a set of key
// terms (content words without stop words, lightly stemmed; tool and file names kept whole). Two statements
// contradict when their polarities are opposite and they share key terms: 3 or more, or all the key terms of
// one of them ("Use pnpm, not npm" has the statement "not npm" with the single term npm, so "Use npm for
// installs" contradicts it, while "Never run npm publish by hand" and "Use npm ci in CI" do not).
// Statements without a cue are ignored, so descriptive sentences never conflict.
//
// Local files that drift reads are untrusted and may be large, so every scan here is linear: sentences and tokens
// are cut by hand, not with regexes that backtrack over long runs of dots or spaces.
import { asList, isActiveRule, isGlobal } from '../model.js'
import { today } from '../util.js'

/** @typedef {{ text: string, polarity: 1|-1, cue: string, terms: Set<string>, line: number }} Statement */

const STOP = new Set(`a an the and or but nor if then than so of to in on at by for with from into onto as is are was
were be been being it its this that these those there here we you they them their our your us i me my he she his her
him not no all any each every some such other others more most less few many much very also just only even still yet
again can could may might will would shall should must do does did done doing have has had having get gets got
when where which who whom whose what why how while before after during until unless because about above below over
under between through per via use uses used using prefer prefers preferred favor favour always never avoid avoids
avoiding don dont doesn didn instead rather ensure make makes sure need needs require requires required stop
thing things way ways code file files e.g i.e etc one ones own new please ever really`.split(/\s+/).filter(Boolean))

/** Tool, runtime and package names: kept whole, never stemmed, 2-letter ones kept. */
export const TOOLS = new Set(`npm pnpm yarn bun npx deno node node.js nodejs pip pipx poetry uv conda pipenv cargo rustup
golang maven mvn gradle docker podman kubectl helm terraform git gh jest vitest mocha jasmine ava pytest unittest
eslint prettier biome ruff black flake8 pylint mypy pyright tsc typescript javascript webpack vite rollup esbuild
parcel babel swc turbo turborepo nx lerna react vue angular svelte next.js nextjs nuxt remix astro fastify koa nestjs
django flask fastapi rails laravel lodash underscore moment dayjs date-fns luxon axios superagent redux zustand mobx
jotai recoil tailwind tailwindcss sass scss styled-components prisma typeorm sequelize knex drizzle mongoose postgres
postgresql mysql mariadb sqlite redis mongodb dynamodb graphql grpc trpc zod yup joi ajv playwright cypress puppeteer
selenium storybook chai sinon nock msw enzyme karma rspec minitest bundler composer phpunit cmake bazel sbt husky
lint-staged commitlint changesets renovate dependabot jquery bootstrap mui antd kotlin java python ruby rust php
swift scala elixir perl bash zsh powershell apollo openapi swagger kafka rabbitmq vercel netlify heroku aws gcp azure
firebase supabase sentry nginx ansible pulumi jenkins circleci gitlab github`.split(/\s+/).filter(Boolean))

const NEG = /\b(?:never|not|no(?!-)|don'?t|do\s+not|does\s+not|doesn'?t|must\s+not|mustn'?t|should\s+not|shouldn'?t|cannot|can'?t|avoid|avoiding|stop\s+using|forbid|forbidden|prohibit|prohibited|disallow|disallowed|ban|banned|without)\b/i
const POS = /\b(?:always|use|uses|using|must|should|do|prefer|prefers|preferred|favou?r|require|requires|required|ensure|make\s+sure|need\s+to|needs\s+to|only)\b/i
const NOT_NEGATION = /\bno\s+(?:more|less|fewer|later|earlier|longer)\s+than\b|\bno\s+matter\b|\bnot\s+only\b|\bno\s+need\b/gi
/** "never forget to", "don't skip" are positive. */
const DOUBLE_NEGATIVE = /^\s+(?:\w+\s+)?(?:forget|hesitate|fail|neglect|skip|omit|miss|ignore)\b/i

/** @param {string} s @returns {{ polarity: 0|1|-1, cue: string }} */
function polarityOf(s) {
  const t = s.replace(NOT_NEGATION, ' ')
  const neg = t.match(NEG)
  if (neg && neg.index !== undefined) {
    const dbl = t.slice(neg.index + neg[0].length).match(DOUBLE_NEGATIVE)
    if (dbl) return { polarity: 1, cue: `${neg[0]}${dbl[0]}`.toLowerCase().replace(/\s+/g, ' ') }
    return { polarity: -1, cue: neg[0].toLowerCase().replace(/\s+/g, ' ') }
  }
  const pos = t.match(POS)
  return pos ? { polarity: 1, cue: pos[0].toLowerCase().replace(/\s+/g, ' ') } : { polarity: 0, cue: '' }
}

/** @param {string} w */
function stem(w) {
  if (TOOLS.has(w) || /[./@]/.test(w)) return w
  if (w.length > 4 && w.endsWith('ies')) return w.slice(0, -3) + 'y'
  if (w.length > 4 && /(?:ss|sh|ch|x|z)es$/.test(w)) return w.slice(0, -2)
  if (w.length > 3 && w.endsWith('s') && !/(?:ss|us|is)$/.test(w)) return w.slice(0, -1)
  return w
}

const EDGE = new Set(['.', '_', '/', '+', '-'])
/** A token without leading or trailing . _ / + - (a linear trim). @param {string} raw */
function trimEdges(raw) {
  let a = 0
  let b = raw.length
  while (a < b && EDGE.has(raw[a])) a++
  while (b > a && EDGE.has(raw[b - 1])) b--
  return raw.slice(a, b)
}

/** Key terms of a clause. @param {string} s @returns {Set<string>} */
export function keyTerms(s) {
  const out = new Set()
  for (const raw of s.split(/[^A-Za-z0-9@/._+-]+/)) {
    const tok = trimEdges(raw)
    if (!tok) continue
    const low = tok.toLowerCase()
    if (STOP.has(low) || /^\d+$/.test(low)) continue
    if (low.length < 3 && !TOOLS.has(low) && !/^[A-Z]{2}$/.test(tok)) continue
    out.add(stem(low))
  }
  return out
}

/** Splits a clause at "instead of", "rather than", "and not", "but not", and "over" after prefer/favor. @param {string} s */
function pivots(s) {
  const re = /prefer|favou?r/i.test(s) ? /\b(?:instead\s+of|rather\s+than|(?:and|but)\s+not|over)\b/i : /\b(?:instead\s+of|rather\s+than|(?:and|but)\s+not)\b/i
  const m = s.match(re)
  if (!m || m.index === undefined) return { before: s, after: '' }
  return { before: s.slice(0, m.index), after: s.slice(m.index + m[0].length) }
}

/**
 * "Never use npm or yarn for installs" says the same thing about each alternative, so it yields one term set
 * per alternative ({npm, install} and {yarn, install}). "and" is not split: "never mix tabs and spaces" is not
 * "never tabs" plus "never spaces".
 * @param {string} clause @param {Set<string>} terms
 * @returns {Set<string>[]}
 */
function alternatives(clause, terms) {
  const words = clause.trim().split(/\s+/)
  /** @type {Set<string>} */
  const alts = new Set()
  for (let i = 1; i < words.length - 1; i++) {
    if (!/^(?:or|nor)$/i.test(words[i])) continue
    for (const w of [words[i - 1], words[i + 1]]) for (const t of keyTerms(w)) alts.add(t)
  }
  const known = [...alts].filter((a) => terms.has(a))
  if (known.length < 2) return [terms]
  return known.map((keep) => new Set([...terms].filter((t) => t === keep || !alts.has(t))))
}

const STOPS = new Set(['.', '!', '?', ';'])
/**
 * Sentences of a line: cut after a run of . ! ? ; that is followed by whitespace or the end. Same result as
 * `line.split(/[.!?;]+(?=\s|$)/)`, without its quadratic backtracking on long runs of dots.
 * @param {string} line
 */
export function sentences(line) {
  const out = []
  let from = 0
  for (let i = 0; i < line.length;) {
    if (!STOPS.has(line[i])) { i++; continue }
    let j = i
    while (j < line.length && STOPS.has(line[j])) j++
    if (j === line.length || /\s/.test(line[j])) { out.push(line.slice(from, i)); from = j }
    i = j
  }
  out.push(line.slice(from))
  return out
}

/**
 * Statements with a polarity and key terms. Lines are 1-based within the text. With a `deadline` (a
 * `performance.now()` value), stops at the first line after it and returns what it has.
 * @param {string} input @param {number} [deadline]
 * @returns {Statement[]}
 */
export function statements(input, deadline = Infinity) {
  const text = String(input ?? '').replace(/\r\n/g, '\n').replace(/[‘’]/g, "'")
  /** @type {Statement[]} */
  const out = []
  const lines = text.split('\n')
  for (let li = 0; li < lines.length; li++) {
    if (deadline !== Infinity && performance.now() > deadline) break
    // Whitespace is collapsed (after markup becomes spaces), so the clause split below never meets a long run of it.
    const line = lines[li].replace(/`/g, ' ').replace(/\*\*|__/g, ' ').replace(/\s+/g, ' ').replace(/^ ?(?:[-*+]|\d+[.)]) /, '')
    for (const sentence of sentences(line)) {
      const clauses = sentence.split(/,\s*|\s+[—–]\s+|\s+-\s+|:\s+|[()]/).map((c) => c.trim()).filter(Boolean)
      /** @type {0|1|-1} */
      let prev = 0
      let carry = ''
      for (const raw of clauses) {
        const clause = carry ? `${carry} ${raw}` : raw
        carry = ''
        const { before, after } = pivots(clause)
        const head = polarityOf(before)
        const headTerms = keyTerms(before)
        if (!headTerms.size && !after) {
          // "Never, ever use npm": a clause with no terms passes its words on to the next one.
          if (head.polarity) carry = clause
          continue
        }
        let polarity = head.polarity
        let cue = head.cue
        // "Never use npm, yarn or bun": a short list continuation inherits the sentence's polarity.
        if (!polarity && prev && (/^(?:or|and|nor)\b/i.test(clause) || clause.split(/\s+/).length <= 4)) {
          polarity = prev
          cue = '(same sentence)'
        }
        if (polarity && headTerms.size) {
          for (const terms of alternatives(before, headTerms)) out.push({ text: before.trim(), polarity, cue, terms, line: li + 1 })
        }
        if (after) {
          const afterTerms = keyTerms(after)
          const flipped = /** @type {1|-1} */ (polarity ? -polarity : -1)
          if (afterTerms.size) out.push({ text: after.trim(), polarity: flipped, cue: clause.match(/instead\s+of|rather\s+than|(?:and|but)\s+not|over/i)?.[0].toLowerCase() ?? 'not', terms: afterTerms, line: li + 1 })
        }
        if (polarity) prev = polarity
      }
    }
  }
  return out
}

/**
 * First pair of statements that contradict, or null.
 * @param {Statement[]} as @param {Statement[]} bs
 * @returns {{ a: Statement, b: Statement, shared: string[] } | null}
 */
export function contradiction(as, bs) {
  for (const a of as) {
    for (const b of bs) {
      if (a.polarity + b.polarity !== 0) continue
      const shared = [...a.terms].filter((t) => b.terms.has(t))
      if (!shared.length) continue
      if (shared.length >= 3 || shared.length === a.terms.size || shared.length === b.terms.size) return { a, b, shared }
    }
  }
  return null
}

/** Static part of a glob, before the first wildcard. @param {string} g */
const staticPrefix = (g) => { const i = g.search(/[*?[{]/); return i === -1 ? g : g.slice(0, i) }

/** Whether two rules can apply to the same file. @param {import('../model.js').Item} a @param {import('../model.js').Item} b */
export function scopesOverlap(a, b) {
  if (isGlobal(a) || isGlobal(b)) return true
  return asList(a.data.scope).some((x) => asList(b.data.scope).some((y) => {
    const px = staticPrefix(x)
    const py = staticPrefix(y)
    return px.startsWith(py) || py.startsWith(px)
  }))
}

/** At most this much of a rule is compared; the schema check already fails longer bodies. */
const MAX_RULE_TEXT = 4096

/** Text of a rule as an agent reads it: title, then body. @param {import('../model.js').Item} r */
export const ruleText = (r) => `${String(r.data.title ?? '').slice(0, 500)}.\n${r.body}`.slice(0, MAX_RULE_TEXT)

/** @param {string} s */
const quote = (s) => { const t = s.replace(/\s+/g, ' ').trim(); return t.length > 50 ? t.slice(0, 49) + '…' : t }

/**
 * @param {import('./schema.js').Doc[]} rules @param {string} [on]
 * @returns {import('./schema.js').Finding[]}
 */
export function checkConflicts(rules, on = today()) {
  const active = rules.filter((r) => isActiveRule(r, on)).map((r) => ({ r, st: statements(ruleText(r)) }))
  /** @type {import('./schema.js').Finding[]} */
  const out = []
  for (let i = 0; i < active.length; i++) {
    for (let j = i + 1; j < active.length; j++) {
      const A = active[i]
      const B = active[j]
      if (!scopesOverlap(A.r, B.r)) continue
      const c = contradiction(B.st, A.st)
      if (!c) continue
      out.push({
        id: 'conflict',
        severity: 'warning',
        file: B.r.rel,
        message: `may contradict ${A.r.rel} on ${c.shared.slice(0, 3).join(', ')}: here "${quote(c.a.text)}" (${c.a.cue}), there "${quote(c.b.text)}" (${c.b.cue})`,
      })
    }
  }
  return out
}
