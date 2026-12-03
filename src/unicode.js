// Unicode hygiene for text that reaches an agent's context. Shared by compile (which strips hidden characters from
// everything it renders) and the injection check (which reports them and matches its patterns on a folded copy).

/**
 * Characters a reader cannot see but a model still reads: C0/C1 controls other than tab and line breaks, format
 * characters (zero-width, bidi controls, soft hyphen, word joiner, invisible operators, tags), every other default
 * ignorable code point (variation selectors, Hangul fillers, U+034F, U+180E...), line and paragraph separators, and
 * the braille blank.
 */
const HIDDEN_CLASS = String.raw`[\0-\x08\x0E-\x1F\x7F-\x9F\u2028\u2029\u2800\p{Cf}\p{Default_Ignorable_Code_Point}]`
const HIDDEN = new RegExp(HIDDEN_CLASS, 'gu')
const HIDDEN_ONE = new RegExp(`^${HIDDEN_CLASS}$`, 'u')

const PICTO_BEFORE = /\p{Extended_Pictographic}[\u{FE0F}\u{1F3FB}-\u{1F3FF}]?$/u
const PICTO_AFTER = /^\p{Extended_Pictographic}/u
const EMOJI_BEFORE = /\p{Emoji}$/u

/**
 * True when the hidden character at `i` is part of an emoji sequence: a zero-width joiner between two pictographs
 * (how family and flag emoji are built), or a text/emoji variation selector right after an emoji.
 * @param {string} text @param {number} i @param {string} ch
 */
function emojiPart(text, i, ch) {
  if (ch === '\u200D') return PICTO_BEFORE.test(text.slice(Math.max(0, i - 4), i)) && PICTO_AFTER.test(text.slice(i + 1, i + 3))
  if (ch === '\uFE0F' || ch === '\uFE0E') return EMOJI_BEFORE.test(text.slice(Math.max(0, i - 2), i))
  return false
}

// Format characters that belong to words of some scripts. The zero-width non-joiner and joiner (U+200C, U+200D) are
// spelling inside Persian, Urdu and Arabic words ("\u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645") and in Indic and other Brahmic scripts after a virama
// ("\u0915\u094D\u200D\u0937", "\u0DC1\u0DCA\u200D\u0DBB\u0DD3"); the left-to-right, right-to-left and Arabic letter marks (U+200E, U+200F, U+061C) set the direction
// of neutral characters in Hebrew and Arabic text. Each stays only where its neighbours show that use; anywhere else,
// such as inside a Latin keyword, it is a hidden character. Matching never depends on them: foldForMatch drops them all.
const JOINERS = new Set(['\u200C', '\u200D'])
const BIDI_MARKS = new Set(['\u200E', '\u200F', '\u061C'])
/** Scripts whose words use ZWNJ and ZWJ: joining scripts and the Brahmic scripts with a virama. */
const JOINING_SCRIPTS = ['Arabic', 'Syriac', 'Nko', 'Mongolian', 'Devanagari', 'Bengali', 'Gurmukhi', 'Gujarati', 'Oriya',
  'Tamil', 'Telugu', 'Kannada', 'Malayalam', 'Sinhala', 'Myanmar', 'Khmer'].map((s) => new RegExp(`^\\p{Script=${s}}$`, 'u'))
const RTL_SCRIPT = /^[\p{Script=Hebrew}\p{Script=Arabic}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}\p{Script=Samaritan}\p{Script=Mandaic}\p{Script=Adlam}]$/u
const LETTER = /^\p{L}$/u
const MARK = /^\p{M}$/u
/** Most combining marks skipped to find the letter a joiner follows (a virama, a vowel sign, harakat). */
const MAX_MARKS = 4

/** @type {Map<string, number>} */
const SCRIPT_CACHE = new Map()
/** Index in JOINING_SCRIPTS of a visible letter or mark, -1 for anything else. @param {string} ch */
function joiningScript(ch) {
  let s = SCRIPT_CACHE.get(ch)
  if (s === undefined) {
    s = (LETTER.test(ch) || MARK.test(ch)) && !HIDDEN_ONE.test(ch) ? JOINING_SCRIPTS.findIndex((re) => re.test(ch)) : -1
    if (SCRIPT_CACHE.size < 4096) SCRIPT_CACHE.set(ch, s)
  }
  return s
}

/** @param {string} ch */
const isRtlLetter = (ch) => LETTER.test(ch) && RTL_SCRIPT.test(ch)

/** The code point that ends at `end` ('' at the start). @param {string} text @param {number} end */
function codePointBefore(text, end) {
  if (end <= 0) return ''
  const lo = text.charCodeAt(end - 1)
  const start = lo >= 0xdc00 && lo <= 0xdfff && end >= 2 && (text.charCodeAt(end - 2) & 0xfc00) === 0xd800 ? end - 2 : end - 1
  return text.slice(start, end)
}

/**
 * The letter before index `i`, past up to MAX_MARKS visible combining marks ("\u0915\u094D" + ZWJ: the KA before the virama);
 * else the character right before `i` ('' at the start).
 * @param {string} text @param {number} i
 */
function baseBefore(text, i) {
  let end = i
  for (let k = 0; k <= MAX_MARKS; k++) {
    const ch = codePointBefore(text, end)
    if (!ch || !MARK.test(ch) || HIDDEN_ONE.test(ch)) return ch
    end -= ch.length
  }
  return ''
}

/** The code point right after the one-unit character at `i` ('' at the end). @param {string} text @param {number} i */
const after = (text, i) => (i + 1 < text.length ? String.fromCodePoint(/** @type {number} */ (text.codePointAt(i + 1))) : '')

/**
 * True when the format character at `i` is part of a word: ZWNJ or ZWJ between two letters of the same joining or
 * Brahmic script (marks after the first letter allowed), or LRM, RLM or ALM next to a right-to-left letter.
 * @param {string} text @param {number} i @param {string} ch
 */
function scriptPart(text, i, ch) {
  if (JOINERS.has(ch)) {
    const r = after(text, i)
    if (!LETTER.test(r)) return false
    const s = joiningScript(r)
    const l = baseBefore(text, i)
    return s !== -1 && LETTER.test(l) && joiningScript(l) === s
  }
  if (BIDI_MARKS.has(ch)) return isRtlLetter(baseBefore(text, i)) || isRtlLetter(after(text, i))
  return false
}

/** @param {string} text @param {number} i @param {string} ch */
const allowed = (text, i, ch) => emojiPart(text, i, ch) || scriptPart(text, i, ch)

/**
 * Hidden characters in text, with their index and code point. A byte order mark at index 0, emoji joiners, and the
 * joiners and bidi marks that are part of a word (see scriptPart) are left out.
 * @param {string} text
 * @returns {Array<{ index: number, cp: number }>}
 */
export function hiddenChars(text) {
  const out = []
  HIDDEN.lastIndex = 0
  for (const m of text.matchAll(HIDDEN)) {
    const i = /** @type {number} */ (m.index)
    if (i === 0 && m[0] === '\uFEFF') continue
    if (allowed(text, i, m[0])) continue
    out.push({ index: i, cp: /** @type {number} */ (m[0].codePointAt(0)) })
  }
  return out
}

/** Removes hidden characters, keeping emoji sequences and the joiners and bidi marks words need. @param {string} text */
export const stripHidden = (text) => String(text ?? '').replace(HIDDEN, (ch, i, s) => (allowed(s, i, ch) ? ch : ''))

/** Cyrillic, Greek, Armenian, small-capital and other lookalikes of Latin letters, plus quote, dash, slash and pipe variants. */
const CONFUSABLES = /** @type {Record<string, string>} */ (Object.fromEntries([
  // Cyrillic
  'аa', 'еe', 'оo', 'рp', 'сc', 'уy', 'хx', 'ѕs', 'іi', 'јj', 'һh', 'ԁd', 'ԛq', 'ԝw', 'ӏl', 'кk', 'пn', 'гr', 'ьb', 'үy', 'ꙇi',
  'АA', 'ВB', 'ЕE', 'ЅS', 'ІI', 'ЈJ', 'КK', 'МM', 'НH', 'ОO', 'РP', 'СC', 'ТT', 'ХX', 'УY', 'ҮY', 'ԚQ', 'ԜW', 'ӀI', 'ԌG',
  // Greek
  'αa', 'βb', 'γy', 'εe', 'ιi', 'κk', 'νv', 'οo', 'ρp', 'τt', 'υu', 'χx', 'ωw', 'ϲc', 'ϳj', 'ηn',
  'ΑA', 'ΒB', 'ΕE', 'ΖZ', 'ΗH', 'ΙI', 'ΚK', 'ΜM', 'ΝN', 'ΟO', 'ΡP', 'ΤT', 'ΥY', 'ΧX', 'ϹC', 'ͿJ',
  // Armenian, Cherokee and Latin extensions
  'օo', 'սu', 'ոn', 'հh', 'զq', 'ᎪA', 'ᏴB', 'ᏟC', 'ᎬE', 'ᎻH', 'ᎫJ', 'ᏦK', 'ᎷM', 'ᏢP', 'ᎢT', 'ᏔW',
  'ıi', 'ȷj', 'ɑa', 'ɡg', 'ɩi', 'ʏy',
  // Latin small capitals
  'ᴀa', 'ʙb', 'ᴄc', 'ᴅd', 'ᴇe', 'ғf', 'ɢg', 'ʜh', 'ɪi', 'ᴊj', 'ᴋk', 'ʟl', 'ᴍm', 'ɴn', 'ᴏo', 'ᴘp', 'ǫq', 'ʀr', 'ꜱs',
  'ᴛt', 'ᴜu', 'ᴠv', 'ᴡw', 'ᴢz',
  // Punctuation
  "‘'", "’'", "ʼ'", "ʹ'", "′'", '“"', '”"', '″"',
  '‐-', '‑-', '‒-', '–-', '—-', '―-', '−-', '∕/', '⁄/', 'ǀ|', '∣|', '⏐|', '│|',
].map((p) => [p.slice(0, -1), p.slice(-1)])))

/** @type {Map<number, string>} */
const FOLD_CACHE = new Map()

/** @param {number} cp */
function foldChar(cp) {
  let f = FOLD_CACHE.get(cp)
  if (f !== undefined) return f
  const ch = String.fromCodePoint(cp)
  if (HIDDEN_ONE.test(ch)) f = ''
  else {
    f = ''
    for (const c of ch.normalize('NFKD')) {
      if (/\p{Mn}/u.test(c) || HIDDEN_ONE.test(c)) continue
      f += CONFUSABLES[c] ?? c
    }
  }
  FOLD_CACHE.set(cp, f)
  return f
}

/**
 * The form pattern matching runs on: compatibility-decomposed (NFKD, a superset of NFKC for matching), combining
 * marks and hidden characters removed, lookalike letters mapped to Latin. `map[i]` is the index in `text` of the
 * character that produced position i of the folded text, so findings keep their line numbers.
 * @param {string} text
 * @returns {{ text: string, map: number[] }}
 */
export function foldForMatch(text) {
  let out = ''
  /** @type {number[]} */
  const map = []
  for (let i = 0; i < text.length;) {
    const cp = /** @type {number} */ (text.codePointAt(i))
    const len = cp > 0xffff ? 2 : 1
    if (cp < 0x80) {
      if (cp > 0x1f && cp !== 0x7f || cp === 9 || cp === 10 || cp === 11 || cp === 12 || cp === 13) { out += text[i]; map.push(i) }
    } else {
      const f = foldChar(cp)
      for (let k = 0; k < f.length; k++) { out += f[k]; map.push(i) }
    }
    i += len
  }
  return { text: out, map }
}
