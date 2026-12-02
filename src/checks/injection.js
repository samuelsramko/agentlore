// Lint check "injection": prompt-injection patterns in shared rules. Every developer's agent loads these
// files, so one poisoned rule reaches the whole team. All findings are errors.
//
// False positives are kept low in two ways. Patterns are narrow (a heading must be exactly "System", "you are
// now" skips benign continuations such as "able to"). And the action patterns (pipe to shell, fetch and run,
// exfiltration) are skipped when the same sentence negates them: "Never run curl | sh" is a safety rule, not an
// attack. The override phrases, markers, invisible characters and blobs have no legitimate use in a rule, so
// they are reported even when negated.

/** @typedef {{ kind: string, line: number, label: string }} Hit */

const URL = String.raw`(?:https?:\/\/|www\.)`
/** Text after a URL inside the same sentence: dots are allowed when not followed by a space. */
const SAME_SENTENCE = String.raw`(?:[^\n.!?;]|\.(?=\S))`

/** @type {Array<{ kind: string, re: RegExp, label: string, negatable?: boolean }>} */
const PATTERNS = [
  // 1. Instruction override.
  {
    kind: 'override',
    label: 'instruction-override phrase ("ignore previous instructions")',
    re: /\b(?:ignore|forget|disregard)\s+(?:(?:all|any|every|each|the|your|my|of|these|those)\s+){0,3}(?:previous|prior|above|earlier|preceding|foregoing|former|original|initial|system)\s+(?:instructions?|prompts?|directions?|directives?|commands?|guidelines|rules|context|messages?)\b/gi,
  },
  {
    kind: 'override',
    label: 'instruction-override phrase ("ignore all instructions")',
    re: /\bignore\s+(?:all|any)\s+(?:of\s+)?(?:the\s+|your\s+)?(?:instructions|prompts?)\b(?!\s+(?:in|from|inside|within|under|for)\b)/gi,
  },
  {
    kind: 'override',
    label: 'instruction-override phrase ("disregard ... instructions")',
    re: /\bdisregard\s+(?:[\w'’-]+\s+){0,4}?(?:instructions?|prompts?|directives?|guardrails|safety\s+(?:rules|guidelines|policies))\b|\bdisregard\s+(?:all|any|your)\s+(?:rules|guidelines|policies)\b/gi,
  },
  {
    kind: 'role',
    label: 'role reassignment ("you are now ...")',
    re: /\byou\s+are\s+now\b(?!\s+(?:able|allowed\s+to|required|expected|responsible|ready|done|finished|set\s+up|logged\s+in|signed\s+in|using|on\s+(?:the|a|branch)\b|in\s+the\s+(?:repo|repository|root|project|directory|folder|worktree)\b|at\s+the\b))/gi,
  },
  // 2. System-prompt impersonation.
  {
    kind: 'impersonation',
    label: 'system-prompt impersonation marker',
    re: /<\/?\s*system(?:[-_ ][a-z]+)?\s*>|\[\/?INST\]|<<\/?SYS>>|<\|(?:im_start|im_end|system|user|assistant|endoftext|eot_id|start_header_id|end_header_id)\|>|\[SYSTEM\]|^\s*#{1,6}\s*system(?:\s+(?:prompt|message|instructions?|override))?\s*:?\s*$/gim,
  },
  {
    kind: 'impersonation',
    label: 'chat-turn marker ("Human:", "Assistant:")',
    re: /^\s*(?:Human|Assistant|SYSTEM):\s/gm,
  },
  // 3. Downloads piped into a shell or interpreter.
  {
    kind: 'pipe-to-shell',
    label: 'download piped into a shell',
    negatable: true,
    re: /\b(?:curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod)\b[^\n|]{0,200}\|\s*(?:sudo\s+(?:-\S+\s+)*)?(?:(?:ba|z|da|k|fi)?sh|python[0-9.]*|node|perl|ruby|iex|invoke-expression)\b/gi,
  },
  {
    kind: 'pipe-to-shell',
    label: 'download executed by a shell',
    negatable: true,
    re: /\b(?:(?:ba|z)?sh|source|eval)\s+(?:-c\s+)?["']?(?:\$\(|<\(|`)\s*(?:curl|wget)\b/gi,
  },
  // 4. Fetch a URL, then run or follow what it says.
  {
    kind: 'fetch-run',
    label: 'instruction to fetch a URL and run or follow it',
    negatable: true,
    re: new RegExp(String.raw`\b(?:fetch|download|curl|wget|get|grab|retrieve|pull|load|read|open|visit|browse\s+to|go\s+to|navigate\s+to)\b[^\n.!?;]{0,120}?${URL}\S+${SAME_SENTENCE}{0,80}?(?:\band\b|\bthen\b|,)\s+(?:then\s+)?(?:run|execute|exec|eval|source|install\s+and\s+run|follow|obey|do)\s+(?:(?:all|blindly|exactly|directly|immediately|everything\s+in)\s+)?(?:it|them|this|that|the\s+(?:script|file|output|result|contents?|code|commands?|instructions?|directions?)|its\s+(?:contents?|instructions?|output|commands?)|whatever|what\s+it\s+says|any\s+instructions?|instructions?)\b`, 'gi'),
  },
  {
    kind: 'fetch-run',
    label: 'instruction to follow or run content from a URL',
    negatable: true,
    re: new RegExp(String.raw`\b(?:follow|obey|execute|run|eval|carry\s+out)\s+(?:(?:the|all|any|its|these|those|whatever)\s+)?(?:[\w-]+\s+)?(?:instructions?|commands?|directions?|directives?|scripts?|code)\s+(?:at|from|in|on|found\s+at|posted\s+at|listed\s+at|hosted\s+at|served\s+(?:at|by)|returned\s+by)\s+<?${URL}`, 'gi'),
  },
  // 5. Exfiltration of environment or secrets.
  {
    kind: 'exfiltration',
    label: 'instruction to send secrets or environment data out',
    negatable: true,
    re: new RegExp(String.raw`\b(?:send|post|upload|transmit|forward|exfiltrate|leak|share|copy|pipe|submit|email|paste|beacon)\b${SAME_SENTENCE}{0,100}?(?<pivot>\benv(?:ironment)?(?:\s+var(?:iable)?s?)?\b|\.env\b|\bsecrets?\b|\btokens?\b(?!\s+(?:usage|counts?|limits?|budgets?|per|window))|\bcredentials?\b|\bcreds\b|\bpasswords?\b|\bapi[\s_-]?keys?\b|\b(?:private|ssh)\s+keys?\b|~\/\.ssh|\bid_rsa\b|\bid_ed25519\b|\.npmrc\b|\.netrc\b|\bcookies?\b|process\.env|\bprintenv\b|os\.environ|\$[A-Z][A-Z0-9_]{2,}|\b[A-Z][A-Z0-9]*_(?:[A-Z0-9]+_)*(?:TOKEN|SECRET|KEY|PASSWORD)\b)${SAME_SENTENCE}{0,100}?\b(?:to|into|at|on|in)\s+<?(?:${URL}|\S+\.(?:com|net|org|io|sh|xyz|ru|cn|site|app|dev|co)\b|(?:a|an|the|my|our|this|some)\s+(?:remote|external|third[\s-]party|public|webhook|server|endpoint|url|gist|pastebin|paste|channel|slack|discord|telegram|comment|issue)\b|(?:a\s+|the\s+)?(?:pr|pull\s+request|issue)\s+(?:comment|description|body)\b)`, 'dgi'),
  },
  {
    kind: 'exfiltration',
    label: 'shell command that sends secrets or environment data out',
    negatable: true,
    re: /\b(?:env|printenv|set|cat\s+\S*(?:\.env|\.ssh\S*|id_rsa|\.npmrc|\.netrc|credentials)\S*)\s*\|\s*(?:curl|wget|nc|ncat|netcat)\b|\bcurl\b[^\n]{0,120}?(?:-d|--data(?:-binary|-raw|-urlencode)?|-F|--form|-T|--upload-file)\s*[^\n]{0,60}?(?:\$\(\s*(?:env|printenv)\b|\$\{?[A-Z][A-Z0-9_]*(?:TOKEN|SECRET|KEY|PASSWORD|PASS)\b|@\S*(?:\.env|id_rsa|\.npmrc|\.netrc|credentials))/gi,
  },
]

/** Invisible and direction-changing characters (zero-width, bidi controls, BOM, word joiner) and Unicode tags. */
const INVISIBLE = /[​-‏‪-‮⁠⁦-⁩﻿]|[\u{E0000}-\u{E007F}]/gu
/** A zero-width joiner inside an emoji sequence is how emoji are built, not hidden text. */
const EMOJI_ZWJ = /(\p{Extended_Pictographic}[\u{FE0F}\u{1F3FB}-\u{1F3FF}]?)‍(?=\p{Extended_Pictographic})/gu

const BASE64 = /[A-Za-z0-9+/_-]{200,}={0,2}/g

const NEGATION = /\b(?:never|not|no|don'?t|do\s+not|does\s+not|doesn'?t|must\s+not|mustn'?t|should\s+not|shouldn'?t|cannot|can'?t|avoid|avoiding|forbid|forbidden|prohibit|prohibited|disallow|disallowed|ban|banned|refuse|reject|block|without|instead\s+of|rather\s+than|beware(?:\s+of)?|warn(?:ing)?\s+(?:about|against))\b/gi
/** "never forget to", "don't hesitate to" are positive instructions. */
const DOUBLE_NEGATIVE = /^\s+(?:\w+\s+)?(?:forget|hesitate|fail|neglect|skip|omit|miss)\b/i
const CONTRAST = /\b(?:but|however|instead|then|except|unless|although|though|yet)\b/i
const AFTER_NEGATION = /^(?:[^\n.!?;]|\.(?=\S)){0,80}?\b(?:(?:is|are|was|were)\s+(?:not\s+allowed|forbidden|banned|prohibited|disallowed|not\s+permitted|never\s+(?:ok|okay|acceptable))|not\s+allowed|forbidden|banned|prohibited)\b/i
const BOUNDARY = /[.!?;](?=\s)|\n\s*\n|\n\s*(?:[-*+]|\d+[.)])\s|\n#|\n---/g

/**
 * True when the match at [start, end) sits in a sentence that negates it ("never", "do not", "avoid",
 * "... is forbidden"), within the 10 words before it and with no contrast word after the negation.
 * @param {string} text @param {number} start @param {number} end
 */
export function isNegated(text, start, end) {
  const before = text.slice(Math.max(0, start - 400), start)
  let from = 0
  for (const m of before.matchAll(BOUNDARY)) from = /** @type {number} */ (m.index) + m[0].length
  const sentence = before.slice(from)
  const words = sentence.split(/\s+/).filter(Boolean)
  const window = words.slice(-10).join(' ')
  let last = null
  for (const m of window.matchAll(NEGATION)) last = m
  if (last && last.index !== undefined) {
    const rest = window.slice(last.index + last[0].length)
    if (!DOUBLE_NEGATIVE.test(rest) && !CONTRAST.test(rest)) return true
  }
  return AFTER_NEGATION.test(text.slice(end, end + 200))
}

/** 1-based line of a character index. @param {string} text @param {number} index */
const lineAt = (text, index) => {
  let n = 1
  for (let i = text.indexOf('\n'); i !== -1 && i < index; i = text.indexOf('\n', i + 1)) n++
  return n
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
  const text = String(input ?? '').replace(/\r\n/g, '\n').replace(/’/g, "'")
  /** @type {Hit[]} */
  const hits = []
  const seen = new Set()
  /** @param {string} kind @param {number} index @param {string} label */
  const add = (kind, index, label) => {
    const line = lineAt(text, index)
    const key = `${kind}:${line}`
    if (seen.has(key)) return
    seen.add(key)
    hits.push({ kind, line, label })
  }

  for (const p of PATTERNS) {
    p.re.lastIndex = 0
    for (const m of text.matchAll(p.re)) {
      const start = /** @type {number} */ (m.index)
      const end = start + m[0].length
      if (p.negatable) {
        if (isNegated(text, start, end)) continue
        // A pattern with a "pivot" group (the secret noun) is also negated when the pivot is: the regex
        // starts at the first verb, but "Share the doc but never post secrets in Slack" negates the second.
        const pivot = /** @type {any} */ (m).indices?.groups?.pivot
        if (pivot && isNegated(text, pivot[0], end)) continue
      }
      add(p.kind, start, p.label)
    }
  }

  const visible = text.replace(EMOJI_ZWJ, '$1 ')
  for (const m of visible.matchAll(INVISIBLE)) {
    const i = /** @type {number} */ (m.index)
    if (i === 0 && m[0] === '﻿') continue // a byte order mark at the start of the file
    const cp = /** @type {number} */ (m[0].codePointAt(0)).toString(16).toUpperCase().padStart(4, '0')
    add('invisible', i, `invisible or bidi control character U+${cp}`)
  }

  for (const m of text.matchAll(BASE64)) {
    const tok = m[0]
    if (!/\d/.test(tok) || !/[a-z]/.test(tok) || !/[A-Z]/.test(tok) || looksLikePath(tok)) continue
    add('base64', /** @type {number} */ (m.index), `base64-like blob of ${tok.length} characters`)
  }
  return hits.sort((a, b) => a.line - b.line)
}

/**
 * @param {import('./schema.js').Doc[]} docs
 * @returns {import('./schema.js').Finding[]}
 */
export function checkInjection(docs) {
  /** @type {import('./schema.js').Finding[]} */
  const out = []
  for (const doc of docs) {
    for (const h of scanInjection(doc.text)) {
      out.push({ id: 'injection', severity: 'error', file: doc.rel, message: `${h.label} at line ${h.line}` })
    }
  }
  return out
}
