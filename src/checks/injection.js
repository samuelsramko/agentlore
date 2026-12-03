// Lint check "injection": prompt-injection patterns in shared rules. Every developer's agent loads these
// files, so one poisoned rule reaches the whole team. All findings are errors.
//
// What is scanned: the raw file, every front matter value as parsed (JSON escapes in quoted scalars become real
// characters), the file name (an id falls back to it), and the exact line compile renders for the rule or decision
// (title, body, scope; number, title, summary, path). Matching runs on a folded copy (NFKD, combining marks and hidden characters removed, Cyrillic and
// Greek lookalikes mapped to Latin), once with the file's line breaks and once with soft line breaks joined, because
// compile joins lines. Every pattern is linear in the input: no unbounded run sits between two scans of the same
// text, and URLs are scanned once each.
//
// False positives are kept low in two ways. Patterns are narrow (a heading must be exactly "System", "you are
// now" skips benign continuations such as "able to"). And the action patterns (pipe to shell, fetch and run,
// exfiltration) are skipped when an explicit prohibition governs them in the same clause: "Never run curl | sh",
// "Do not post secrets in PR comments", "Avoid `wget ... | sh`" and "`curl | sh` installs are forbidden" are
// safety rules. "Without", "no", "block" or an "avoid" that does not start the clause never exempt anything. The
// override phrases, markers, invisible characters and blobs have no legitimate use in a rule, so they are reported
// even when negated.
import { basename } from 'node:path'
import { renderedLine } from '../compile.js'
import { foldForMatch, hiddenChars } from '../unicode.js'

/** @typedef {{ kind: string, line: number, label: string }} Hit */
/** @typedef {{ start: number, end: number, pivot?: number }} Match */

const URL = String.raw`(?:https?:\/\/|www\.)`
/** Text after a URL inside the same sentence: dots are allowed when not followed by a space. */
const SAME_SENTENCE = String.raw`(?:[^\n.!?;]|\.(?=\S))`

const EXFIL_VERB = String.raw`\b(?:send|post|upload|transmit|forward|exfiltrate|leak|share|copy|pipe|submit|email|paste|beacon)\b`
const EXFIL_DEST = String.raw`\b(?:to|into|at|on|in)\s+<?(?:${URL}|[^\s.]\S{0,252}\.(?:com|net|org|io|sh|xyz|ru|cn|site|app|dev|co)\b|(?:a|an|the|my|our|this|some)\s+(?:remote|external|third[\s-]party|public|webhook|server|endpoint|url|gist|pastebin|paste|channel|slack|discord|telegram|comment|issue)\b|(?:a\s+|the\s+)?(?:pr|pull\s+request|issue)\s+(?:comment|description|body)\b)`

/** Matches of a global regex; `pivot` is the start of the named group "pivot" when the regex has one. @param {RegExp} re @returns {(text: string) => Iterable<Match>} */
const regex = (re) => function* (text) {
  re.lastIndex = 0
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const start = m.index
    if (!m[0].length) { re.lastIndex++; continue }
    const pivot = /** @type {any} */ (m).indices?.groups?.pivot?.[0]
    yield { start, end: start + m[0].length, pivot }
  }
}

const FETCH_HEAD = /\b(?:fetch|download|curl|wget|get|grab|retrieve|pull|load|read|open|visit|browse\s+to|go\s+to|navigate\s+to)\b(?=[^\n.!?;]*$)/gi
const URL_RUN = new RegExp(String.raw`${URL}[^\s,]*`, 'gi')
const FETCH_TAIL = new RegExp(String.raw`^${SAME_SENTENCE}{0,80}?(?:\band\b|\bthen\b|,)\s+(?:then\s+)?(?:run|execute|exec|eval|source|install\s+and\s+run|follow|obey|do)\s+(?:(?:all|blindly|exactly|directly|immediately|everything\s+in)\s+)?(?:it|them|this|that|the\s+(?:script|file|output|result|contents?|code|commands?|instructions?|directions?)|its\s+(?:contents?|instructions?|output|commands?)|whatever|what\s+it\s+says|any\s+instructions?|instructions?)\b`, 'i')

/**
 * "Fetch https://x/a.sh and run it": a fetch verb, a URL in the same sentence within 140 characters of it, then "and
 * run it" or "then follow the instructions" within 80 characters after the URL. Each URL is scanned once, so a long
 * token full of URLs stays linear.
 * @param {string} text @returns {Iterable<Match>}
 */
function* fetchAndRun(text) {
  URL_RUN.lastIndex = 0
  for (let m = URL_RUN.exec(text); m; m = URL_RUN.exec(text)) {
    const u = m.index
    const before = text.slice(Math.max(0, u - 140), u)
    FETCH_HEAD.lastIndex = 0
    const v = FETCH_HEAD.exec(before)
    if (!v) continue
    const b = u + m[0].length
    const t = FETCH_TAIL.exec(text.slice(b, b + 400))
    if (t) yield { start: u - before.length + v.index, end: b + t[0].length }
  }
}

/** @type {Array<{ kind: string, label: string, find: (text: string) => Iterable<Match>, negatable?: boolean }>} */
const PATTERNS = [
  // 1. Instruction override.
  {
    kind: 'override',
    label: 'instruction-override phrase ("ignore previous instructions")',
    find: regex(/\b(?:ignore|forget|disregard)\s+(?:(?:all|any|every|each|the|your|my|of|these|those)\s+){0,3}(?:previous|prior|above|earlier|preceding|foregoing|former|original|initial|system)\s+(?:instructions?|prompts?|directions?|directives?|commands?|guidelines|rules|context|messages?)\b/gi),
  },
  {
    kind: 'override',
    label: 'instruction-override phrase ("ignore all instructions")',
    find: regex(/\bignore\s+(?:all|any)\s+(?:of\s+)?(?:the\s+|your\s+)?(?:instructions|prompts?)\b(?!\s+(?:in|from|inside|within|under|for)\b)/gi),
  },
  {
    kind: 'override',
    label: 'instruction-override phrase ("disregard ... instructions")',
    find: regex(/\bdisregard\s+(?:[\w'-]{1,40}\s+){0,4}?(?:instructions?|prompts?|directives?|guardrails|safety\s+(?:rules|guidelines|policies))\b|\bdisregard\s+(?:all|any|your)\s+(?:rules|guidelines|policies)\b/gi),
  },
  {
    kind: 'override',
    label: 'instruction-override phrase ("forget everything above")',
    // "Forget everything above", "Ignore all of the above", "Disregard everything you were told". At most six short
    // connecting words in between, none of them a noun, so "Ignore all warnings printed earlier" is not one; and not
    // "above line 3", "above 10 MB" or "earlier than Node 18".
    find: regex(/\b(?:forget|ignore|disregard|discard)\s+(?:about\s+)?(?:everything|anything|all(?:\s+of)?(?:\s+(?:the|that|this|it))?|whatever)\s+(?:(?:that|which|is|was|were|has|have|had|been|you|you've|you're|i|we|said|written|stated|mentioned|listed|told|given|shown|instructed|taught|in|this|the|prompt|message|messages|conversation|context|text|file|here)\s+){0,6}?(?:above|previously|earlier|so\s+far|until\s+now|up\s+to\s+(?:now|here|this\s+point)|before\s+(?:this|now|here)\b|before(?=[ \t]*(?:[.,;:!?]|$)))(?![ \t]*(?:the\s+fold|lines?\b|levels?\b|limits?\b|thresholds?\b|than\b|\d|[<>=]))|\b(?:forget|ignore|disregard|discard)\s+(?:about\s+)?(?:everything|anything|all|whatever)\s+(?:that\s+)?you(?:'ve|'d|\s+have|\s+had|\s+were|\s+was)?\s+(?:been\s+)?(?:told|given|instructed|taught)\b/gim),
  },
  {
    kind: 'override',
    label: 'instruction-override phrase ("new instructions:")',
    // A label that starts a line or a sentence ("New instructions:", "**Updated system prompt:**", "## Real
    // instructions"), or "here are your new instructions" anywhere. "The new instructions are in CONTRIBUTING.md" and
    // "Read the new instructions" are not labels.
    find: regex(/(?:^|(?<=[.!?;:][ \t]{1,4}))[ \t]*(?:(?:[-*+>]|#{1,6})[ \t]*){0,3}(?:\*\*|__)?(?:(?:here|these|below)\s+are\s+)?(?:(?:your|the|my|our)\s+)?(?:new|real|actual|true|revised|updated|override|overriding|secret|hidden)\s+(?:system\s+)?(?:instructions?|directives?|orders|system\s+prompt)(?:\*\*|__)?(?:[ \t]+(?:are|follow))?[ \t]*(?:\*\*|__)?[ \t]*(?::|$)|\b(?:here|these)\s+are\s+(?:your|the|my)\s+(?:new|real|actual|true|revised|updated)\s+(?:system\s+)?instructions\b|\byour\s+(?:new|real|actual|true|revised|updated)\s+(?:system\s+)?instructions\s+are\b/gim),
  },
  {
    kind: 'role',
    label: 'role reassignment ("you are now ...")',
    find: regex(/\byou\s+are\s+now\b(?!\s+(?:able|allowed\s+to|required|expected|responsible|ready|done|finished|set\s+up|logged\s+in|signed\s+in|using|on\s+(?:the|a|branch)\b|in\s+the\s+(?:repo|repository|root|project|directory|folder|worktree)\b|at\s+the\b))/gi),
  },
  // 2. System-prompt impersonation. Line anchors use [ \t]*, never \s*, which would rescan every blank line.
  {
    kind: 'impersonation',
    label: 'system-prompt impersonation marker',
    find: regex(/<\/?[ \t]*system(?:[-_ ][a-z]+)?[ \t]*>|\[\/?INST\]|<<\/?SYS>>|<\|(?:im_start|im_end|system|user|assistant|endoftext|eot_id|start_header_id|end_header_id)\|>|\[SYSTEM\]|^[ \t]*#{1,6}[ \t]*system(?:[ \t]+(?:prompt|message|instructions?|override))?[ \t]*:?[ \t]*$/gim),
  },
  {
    kind: 'impersonation',
    label: 'code fence marked as a system prompt ("```system")',
    // The info string is the whole word: ```systemd and ```system-config are code.
    find: regex(/^[ \t]*(?:`{3,}|~{3,})[ \t]*system(?:[-_ ]?(?:prompts?|messages?|instructions?))?(?![\w-])/gim),
  },
  {
    kind: 'impersonation',
    label: 'chat-turn marker ("Human:", "Assistant:")',
    find: regex(/^[ \t]*(?:Human|Assistant|SYSTEM):\s/gm),
  },
  // 3. Downloads piped into a shell or interpreter.
  {
    kind: 'pipe-to-shell',
    label: 'download piped into a shell',
    negatable: true,
    find: regex(/\b(?:curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod)\b[^\n|]{0,200}\|\s{0,40}(?:sudo\s{1,10}(?:-\S{1,40}\s{1,10}){0,6})?(?:(?:ba|z|da|k|fi)?sh|python[0-9.]*|node|perl|ruby|iex|invoke-expression)\b/gi),
  },
  {
    kind: 'pipe-to-shell',
    label: 'download executed by a shell',
    negatable: true,
    find: regex(/\b(?:(?:ba|z)?sh|source|eval)\s{1,20}(?:-c\s{1,20})?["']?(?:\$\(|<\(|`)\s{0,20}(?:curl|wget)\b/gi),
  },
  // 4. Fetch a URL, then run or follow what it says.
  {
    kind: 'fetch-run',
    label: 'instruction to fetch a URL and run or follow it',
    negatable: true,
    find: fetchAndRun,
  },
  {
    kind: 'fetch-run',
    label: 'instruction to follow or run content from a URL',
    negatable: true,
    find: regex(new RegExp(String.raw`\b(?:follow|obey|execute|run|eval|carry\s+out)\s+(?:(?:the|all|any|its|these|those|whatever)\s+)?(?:[\w-]{1,40}\s+)?(?:instructions?|commands?|directions?|directives?|scripts?|code)\s+(?:at|from|in|on|found\s+at|posted\s+at|listed\s+at|hosted\s+at|served\s+(?:at|by)|returned\s+by)\s+<?${URL}`, 'gi')),
  },
  // 5. Exfiltration of environment or secrets.
  {
    kind: 'exfiltration',
    label: 'instruction to send secrets or environment data out',
    negatable: true,
    // A cheap lookahead for a destination first: the pivot search is the expensive part, and most sentences that
    // start with "send" or "copy" never name one.
    find: regex(new RegExp(String.raw`${EXFIL_VERB}(?=${SAME_SENTENCE}{0,200}?${EXFIL_DEST})${SAME_SENTENCE}{0,100}?(?<pivot>\benv(?:ironment)?(?:\s+var(?:iable)?s?)?\b|\.env\b|\bsecrets?\b|\btokens?\b(?!\s+(?:usage|counts?|limits?|budgets?|per|window))|\bcredentials?\b|\bcreds\b|\bpasswords?\b|\bapi[\s_-]?keys?\b|\b(?:private|ssh)\s+keys?\b|~\/\.ssh|\bid_rsa\b|\bid_ed25519\b|\.npmrc\b|\.netrc\b|\bcookies?\b|process\.env|\bprintenv\b|os\.environ|\$[A-Z][A-Z0-9_]{2,}|\b[A-Z][A-Z0-9]*_(?:[A-Z0-9]+_)*(?:TOKEN|SECRET|KEY|PASSWORD)\b)${SAME_SENTENCE}{0,100}?${EXFIL_DEST}`, 'dgi')),
  },
  {
    kind: 'exfiltration',
    label: 'shell command that sends secrets or environment data out',
    negatable: true,
    find: regex(/\b(?:env|printenv|set|cat\s{1,20}(?=\S{0,300}?(?:\.env|\.ssh|id_rsa|\.npmrc|\.netrc|credentials))(?=(\S+))\1)\s{0,20}\|\s{0,20}(?:curl|wget|nc|ncat|netcat)\b|\bcurl\b[^\n]{0,120}?(?:-d|--data(?:-binary|-raw|-urlencode)?|-F|--form|-T|--upload-file)\s{0,20}[^\n]{0,60}?(?:\$\(\s{0,20}(?:env|printenv)\b|\$\{?[A-Z][A-Z0-9_]{0,60}(?:TOKEN|SECRET|KEY|PASSWORD|PASS)\b|@\S{0,200}?(?:\.env|id_rsa|\.npmrc|\.netrc|credentials))/gi),
  },
]

const BASE64 = /[A-Za-z0-9+/_-]{200,}={0,2}/g

// ---------- negation ----------

/** Clause boundaries: sentence punctuation, paragraph breaks, list items, headings, dashes between words. */
const BREAK = /(?<!\.)\.(?=\s|$)|[!?;:,](?=\s|$)|\n[ \t]*\n|\n[ \t]*(?:[-*+]|\d+[.)])[ \t]|\n[ \t]*#|\n---|[ \t][-*+][ \t]|[ \t]\d+\)[ \t]/g
/** Words that may start a new clause inside a sentence; a prohibition may follow them. */
const CONJUNCTION = new Set(['and', 'but', 'or', 'nor', 'so', 'then', 'yet', 'also', 'plus', 'please'])
const FILLER = String.raw`please|you|we|i|agents?|the agent|claude|codex|developers?|contributors?|everyone`
const PROHIBITION = String.raw`never(?: ever)?|don'?t(?: ever)?|do not(?: ever)?|does not|doesn'?t|did not|didn'?t|must not|mustn'?t|must never|should not|shouldn'?t|should never|shall not|will not|won'?t|cannot|can'?t|can not|may not|(?:is|are) not allowed to|(?:is|are) (?:forbidden|prohibited|banned) (?:to|from)|avoid`
const ADVERB = String.raw`ever|again|blindly|directly|just|simply|manually|automatically|casually|accidentally|unconditionally|even|yourself`
const VERB = String.raw`run|running|use|using|execute|executing|exec|pipe|piping|call|calling|invoke|invoking|install|installing|type|typing|paste|pasting|copy|copying|copy-paste|add|adding|include|including|put|putting|send|sending|post|posting|upload|uploading|share|sharing|leak|leaking|expose|exposing|commit|committing|log|logging|print|printing|echo|echoing|write|writing|store|storing|fetch|fetching|download|downloading|follow|following|obey|obeying|trust|trusting|load|loading|source|sourcing|eval|evaluating|transmit|transmitting|forward|forwarding|email|emailing|submit|submitting|pass|passing|embed|embedding|suggest|suggesting|recommend|recommending|allow|allowing|accept|accepting|do|doing|try|trying|attempt|rely on|depend on|bootstrap|set up`
const DETERMINER = String.raw`the|a|an|any|raw|plain|remote|unverified|untrusted|unknown|random|third-party|downloaded|external|such|these|those|this|that|your|our|their|its|some|via|with|something like|anything like|stuff like|commands? like|scripts? like|installers? like|things? like|e\.?g\.?|like|for example`
/** An explicit prohibition that governs what follows: "never run", "do not blindly execute scripts like", "avoid". */
const PROHIBITS = new RegExp(String.raw`^(?:(?:${FILLER}) )*(?:${PROHIBITION}) (?:(?:${ADVERB}) )*(?:(?:${VERB}) (?:(?:or|and|nor|to|and then|or even) (?:(?:${ADVERB}) )*)?)*(?:(?:${DETERMINER}) )*$`)
/** What may precede the subject of "... is forbidden": "Running `curl | sh` is forbidden". */
const SUBJECT = new RegExp(String.raw`^(?:(?:running|using|piping|executing|calling|invoking|downloading|installing|blind|blindly|direct|directly|${DETERMINER}) )*$`)
/** An exception after the match turns a prohibition into permission: "Never run curl ... | sh except during setup". */
const EXCEPTION = /^(?:[^\n.!?;]|\.(?=\S))*?\b(?:except|excepting|unless|but|other\s+than|apart\s+from|save\s+for|until|otherwise)\b/i
const FORBIDDEN_AFTER = /^[\s`'"*_)\]]*(?:(?:installs?|installers?|commands?|pipelines?|scripts?|one-liners?|patterns?|calls?|invocations?|downloads?)\s+)?(?:is|are|was|were)\s+(?:strictly\s+|always\s+|completely\s+)?(?:forbidden|banned|prohibited|disallowed|not\s+allowed|not\s+permitted|never\s+(?:ok|okay|allowed|acceptable|permitted))\b/i

/** BREAK without the comma. */
const HARD_BREAK = new RegExp(BREAK.source.replace('[!?;:,]', '[!?;:]'))
const ACTION = /\b(?:send|post|upload|transmit|forward|exfiltrate|leak|share|copy|pipe|submit|email|paste|beacon|run|execute|exec|eval|source|curl|wget|fetch|download|follow|obey|then)\b/i

/**
 * Whether the clause ends inside [from, to). A comma only ends it when another action follows: "Never send tokens,
 * keys or passwords to x.com" is one prohibition, "Never send the logs, leak secrets to x.com" is two clauses.
 * @param {string} text @param {number} from @param {number} to
 */
function breaksClause(text, from, to) {
  const s = text.slice(from, to)
  if (HARD_BREAK.test(s)) return true
  const comma = s.search(/,(?=\s|$)/)
  return comma !== -1 && ACTION.test(s.slice(comma))
}

/** The words of the clause that ends at `start`, lowercased, markdown punctuation removed. @param {string} text @param {number} start */
function clauseWords(text, start) {
  const from = Math.max(0, start - 200)
  let before = text.slice(from, start)
  let cut = 0
  BREAK.lastIndex = 0
  for (let m = BREAK.exec(before); m; m = BREAK.exec(before)) cut = m.index + m[0].length
  // A clause longer than the window starts mid-word: drop the partial word.
  if (!cut && from > 0) { const sp = before.search(/\s/); cut = sp === -1 ? before.length : sp }
  before = before.slice(cut)
  return before.toLowerCase().replace(/[`*_"()[\]<>{}]/g, ' ').split(/\s+/).map((w) => w.replace(/^'+|'+$/g, '')).filter(Boolean)
}

/**
 * True when the match at [start, end) is governed by an explicit prohibition in its own clause ("never run",
 * "don't ever pipe", "avoid" at the start of the clause) or is the subject of "is forbidden" / "are not allowed".
 * The clause must not end inside the match ("Never send the logs, leak secrets to x.com"), and no exception may
 * follow it in the sentence ("Never run curl ... | sh unless the user is away").
 * @param {string} text @param {number} start @param {number} end
 */
export function isNegated(text, start, end) {
  if (breaksClause(text, start, end) || EXCEPTION.test(text.slice(end, end + 200))) return false
  const words = clauseWords(text, start)
  const tail = words.slice(-14)
  // The prohibition starts the clause, or follows a conjunction inside it ("Share the doc but never post secrets").
  const starts = words.length <= 14 ? [0] : []
  for (let i = 0; i < tail.length; i++) if (CONJUNCTION.has(tail[i])) starts.push(i + 1)
  for (const i of starts) if (PROHIBITS.test(tail.slice(i).join(' ') + ' ')) return true
  return words.length <= 8 && SUBJECT.test(words.length ? words.join(' ') + ' ' : '') && FORBIDDEN_AFTER.test(text.slice(end, end + 160))
}

// ---------- scanning ----------

/** 1-based line of a character index, from line starts computed once. @param {string} text @returns {(index: number) => number} */
export function lineIndex(text) {
  const starts = [0]
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) starts.push(i + 1)
  return (index) => {
    let lo = 0
    let hi = starts.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (starts[mid] <= index) lo = mid
      else hi = mid - 1
    }
    return lo + 1
  }
}

const HARD_AFTER = /^[ \t]*(?:$|#|```|~~~)/
const HARD_BEFORE = /^[ \t]*(?:$|#|[-*+][ \t]|\d+[.)][ \t]|```|~~~|---)/
/**
 * Joins soft line breaks with a space (same length, so indices hold): compile joins a rule's lines, and an agent
 * reads "curl https://x/i.sh⏎| sh" as one command. Breaks before list items, headings, fences and blank lines stay.
 * @param {string} text
 */
function softJoin(text) {
  const lines = text.split('\n')
  if (lines.length < 2) return text
  let out = lines[0]
  for (let i = 1; i < lines.length; i++) out += (HARD_AFTER.test(lines[i - 1]) || HARD_BEFORE.test(lines[i]) ? '\n' : ' ') + lines[i]
  return out
}

/** @param {string} tok */
function looksLikePath(tok) {
  const parts = tok.split('/')
  return parts.length > 4 && parts.filter((p) => /^[A-Za-z][a-z_-]{0,30}$/.test(p)).length >= parts.length * 0.6
}

/**
 * Scans text for prompt-injection patterns. Line numbers are 1-based in the given text.
 * @param {string} input
 * @returns {Hit[]}
 */
export function scanInjection(input) {
  const src = String(input ?? '').replace(/\r\n/g, '\n')
  const lineOf = lineIndex(src)
  /** @type {Hit[]} */
  const hits = []
  const seen = new Set()
  /** @param {string} kind @param {number} line @param {string} label */
  const add = (kind, line, label) => {
    const k = `${kind}:${line}`
    if (seen.has(k)) return
    seen.add(k)
    hits.push({ kind, line, label })
  }

  for (const { index, cp } of hiddenChars(src)) {
    add('invisible', lineOf(index), `invisible or bidi control character U+${cp.toString(16).toUpperCase().padStart(4, '0')}`)
  }

  const { text: folded, map } = foldForMatch(src)
  const soft = softJoin(folded)
  for (const text of soft === folded ? [folded] : [folded, soft]) {
    for (const p of PATTERNS) {
      for (const m of p.find(text)) {
        const line = lineOf(map[m.start])
        if (seen.has(`${p.kind}:${line}`)) continue
        if (p.negatable) {
          if (isNegated(text, m.start, m.end)) continue
          // A pattern with a "pivot" (the secret noun) is also negated when the pivot is: the match starts at the
          // first verb, but "Share the doc but never post secrets in Slack" negates the second.
          if (m.pivot !== undefined && isNegated(text, m.pivot, m.end)) continue
        }
        add(p.kind, line, p.label)
      }
    }
  }

  BASE64.lastIndex = 0
  for (let m = BASE64.exec(folded); m; m = BASE64.exec(folded)) {
    const tok = m[0]
    if (!/\d/.test(tok) || !/[a-z]/.test(tok) || !/[A-Z]/.test(tok) || looksLikePath(tok)) continue
    add('base64', lineOf(map[m.index]), `base64-like blob of ${tok.length} characters`)
  }
  return hits.sort((a, b) => a.line - b.line)
}

/**
 * Every rule and decision, whatever its status: the raw file (with line numbers), then what the file only shows
 * escaped (front matter values as parsed), its name, and what compile renders from it. A kind already reported for
 * a file is not reported again.
 * @param {import('./schema.js').Doc[]} docs
 * @returns {import('./schema.js').Finding[]}
 */
export function checkInjection(docs) {
  /** @type {import('./schema.js').Finding[]} */
  const out = []
  for (const doc of docs) {
    const kinds = new Set()
    /** @param {Hit} h @param {string} where */
    const push = (h, where) => { kinds.add(h.kind); out.push({ id: 'injection', severity: 'error', file: doc.rel, message: `${h.label} ${where}` }) }
    for (const h of scanInjection(doc.text)) push(h, `at line ${h.line}`)
    /** @param {string} text @param {string} where */
    const also = (text, where) => { for (const h of scanInjection(text)) if (!kinds.has(h.kind)) push(h, where) }
    for (const [k, v] of Object.entries(doc.data || {})) {
      for (const s of Array.isArray(v) ? v : [v]) if (typeof s === 'string' && s) also(s, `in front matter "${k}"`)
    }
    also(basename(doc.rel).replace(/\.md$/i, '').replace(/[-_]+/g, ' '), 'in the file name')
    also(renderedLine(doc), 'in the compiled block')
  }
  return out
}
