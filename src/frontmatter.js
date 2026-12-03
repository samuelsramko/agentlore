// Restricted YAML front matter: key: value lines, scalars, inline lists, block lists. No nested maps.
// Unknown keys survive a round trip; key order is preserved.

const FENCE = '---'

/** @param {string} text @returns {{ data: Record<string, any>, body: string, hasFrontMatter: boolean }} */
export function parse(text) {
  const src = String(text ?? '').replace(/^﻿/, '').replace(/\r\n/g, '\n')
  if (!src.startsWith(FENCE + '\n')) return { data: {}, body: src, hasFrontMatter: false }
  const end = src.indexOf('\n' + FENCE, FENCE.length)
  if (end === -1) return { data: {}, body: src, hasFrontMatter: false }
  const head = src.slice(FENCE.length + 1, end)
  let rest = src.slice(end + 1 + FENCE.length)
  if (rest.startsWith('\n')) rest = rest.slice(1)
  return { data: parseBlock(head), body: rest, hasFrontMatter: true }
}

/** A lone CR or U+2028/2029 left in a line after splitting on \n. */
const LINE_BREAK = /[\r\u2028\u2029]/

/** @param {string} head */
function parseBlock(head) {
  /** @type {Record<string, any>} */
  const data = {}
  const lines = head.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (!line.trim() || line.trimStart().startsWith('#')) continue
    // The key is matched by a regex, the value is taken with slice. A single `^key:\s*(.*)$` backtracks
    // quadratically on a line with a long run of spaces before a lone \r or U+2028 (`.` stops there, `$` fails,
    // and `\s*` gives back one space at a time). Same result: leading whitespace is skipped, and a value that
    // still holds a line break is not a value (the key is ignored).
    const m = line.match(/^([A-Za-z0-9_.-]+):/)
    if (!m) continue
    const rest = line.slice(m[0].length).trimStart()
    if (LINE_BREAK.test(rest)) continue
    const key = m[1]
    const raw = stripComment(rest)
    if (raw === '') {
      const items = []
      while (i + 1 < lines.length && /^\s+-\s?/.test(lines[i + 1])) {
        i++
        items.push(scalar(stripComment(lines[i].replace(/^\s+-\s?/, ''))))
      }
      data[key] = items.length ? items : null
      continue
    }
    data[key] = value(raw)
  }
  return data
}

/** Removes a trailing ` # comment` outside quotes. @param {string} s */
function stripComment(s) {
  let q = ''
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (q) { if (c === q && s[i - 1] !== '\\') q = '' ; continue }
    if (c === '"' || c === "'") { q = c; continue }
    if (c === '#' && (i === 0 || /\s/.test(s[i - 1]))) return s.slice(0, i).trimEnd()
  }
  return s.trim()
}

/** @param {string} raw */
function value(raw) {
  if (raw.startsWith('[') && raw.endsWith(']')) return splitInline(raw.slice(1, -1)).map(scalar)
  return scalar(raw)
}

/** @param {string} inner */
function splitInline(inner) {
  const out = []
  let cur = ''
  let q = ''
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i]
    if (q) { cur += c; if (c === q && inner[i - 1] !== '\\') q = ''; continue }
    if (c === '"' || c === "'") { q = c; cur += c; continue }
    if (c === ',') { out.push(cur.trim()); cur = ''; continue }
    cur += c
  }
  if (cur.trim()) out.push(cur.trim())
  return out
}

/** @param {string} raw */
function scalar(raw) {
  const s = raw.trim()
  if (s === '') return ''
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try { return JSON.parse(s) } catch { return s.slice(1, -1) }
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) return s.slice(1, -1).replace(/''/g, "'")
  if (s === 'true') return true
  if (s === 'false') return false
  if (s === 'null' || s === '~') return null
  if (/^-?(0|[1-9]\d{0,15})$/.test(s)) return Number(s)
  return s
}

/** @param {any} v */
function fmtScalar(v) {
  if (v === null || v === undefined) return 'null'
  if (typeof v === 'boolean' || typeof v === 'number') return String(v)
  const s = String(v)
  // Plain only when a strict YAML parser would read it back as the same string:
  // no leading indicator (* & @ ` ! | > % ? - [ { ' " # ~), no ": " or " #", no trailing space.
  const plain = /^[A-Za-z0-9_./+][A-Za-z0-9 _@./~*+()-]*$/.test(s) && !/\s$/.test(s) &&
    !/^(true|false|null|yes|no|on|off|-?\d+(\.\d+)?)$/i.test(s) && !s.includes(': ') && !s.includes(' #')
  return plain ? s : JSON.stringify(s)
}

/** @param {Record<string, any>} data @param {string} body @returns {string} */
export function stringify(data, body = '') {
  const lines = [FENCE]
  for (const [k, v] of Object.entries(data)) {
    if (v === undefined) continue
    if (Array.isArray(v)) lines.push(`${k}: [${v.map(fmtScalar).join(', ')}]`)
    else lines.push(`${k}: ${fmtScalar(v)}`)
  }
  lines.push(FENCE)
  const b = String(body ?? '').replace(/^\n+/, '')
  return lines.join('\n') + '\n' + (b.endsWith('\n') || b === '' ? b : b + '\n')
}
