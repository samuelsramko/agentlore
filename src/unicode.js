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

/**
 * Hidden characters in text, with their index and code point. A byte order mark at index 0 and emoji joiners are
 * left out.
 * @param {string} text
 * @returns {Array<{ index: number, cp: number }>}
 */
export function hiddenChars(text) {
  const out = []
  HIDDEN.lastIndex = 0
  for (const m of text.matchAll(HIDDEN)) {
    const i = /** @type {number} */ (m.index)
    if (i === 0 && m[0] === '\uFEFF') continue
    if (emojiPart(text, i, m[0])) continue
    out.push({ index: i, cp: /** @type {number} */ (m[0].codePointAt(0)) })
  }
  return out
}

/** Removes hidden characters, keeping emoji sequences intact. @param {string} text */
export const stripHidden = (text) => String(text ?? '').replace(HIDDEN, (ch, i, s) => (emojiPart(s, i, ch) ? ch : ''))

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
