// Source "claude-memory": Claude Code auto memory, <claudeDir>/projects/<projectKey>/memory/*.md plus MEMORY.md bullets.
//
// On-disk format (Claude Code 2.x): one file per memory with front matter
//   name: <slug>            description: <one line>
//   metadata:               (nested map; older files put `type:` at the top level)
//     node_type: memory
//     type: user | feedback | project | reference
//     originSessionId: ...  modified: ...
// and a markdown body: the fact or rule, then optional "**Why:**" and "**How to apply:**" paragraphs and
// [[wikilinks]] to other memories. MEMORY.md is an index of `- [Title](file.md) — hook` lines.
import { readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { claudeDir, claudeProjectKey } from '../paths.js'
import { normalize } from '../util.js'
import {
  capitalize, cleanInline, displayPath, isDir, isImperative, looksPersonal, readSource, repoRoots, sentences, skippedNote,
  splitLearning, takeBudget, takeSentences, titleInfo,
} from './common.js'

export const id = 'claude-memory'

const KEEP_TYPES = new Set(['feedback', 'project', ''])

/**
 * Front matter with one level of nested maps (`metadata:` + indented keys), which the core parser does not read.
 * @param {string} text @returns {{ data: Record<string, any>, body: string, hasFrontMatter: boolean }}
 */
export function parseMemory(text) {
  const src = String(text ?? '').replace(/^﻿/, '').replace(/\r\n/g, '\n')
  const m = src.match(/^---\n([\s\S]*?)\n---[ \t]*(?:\n|$)/)
  if (!m) return { data: {}, body: src, hasFrontMatter: false }
  /** @type {Record<string, any>} */
  const data = {}
  const lines = m[1].split('\n')
  // `[\s\S]*` rather than `(.*)$`: a lone \r or U+2028 in a line would make `\s*(.*)$` backtrack quadratically.
  for (let i = 0; i < lines.length; i++) {
    const kv = lines[i].match(/^([A-Za-z0-9_.-]+):\s*([\s\S]*)/)
    if (!kv) continue
    const [, key, raw] = kv
    if (raw === '' || /^[>|][+-]?$/.test(raw)) {
      /** @type {Record<string, any>} */
      const nested = {}
      const block = []
      while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1])) {
        i++
        const sub = lines[i].match(/^\s+([A-Za-z0-9_.-]+):\s*([\s\S]*)/)
        if (sub && raw === '') nested[sub[1]] = scalar(sub[2])
        else block.push(lines[i].trim())
      }
      data[key] = raw === '' && Object.keys(nested).length ? nested : block.join(raw.startsWith('|') ? '\n' : ' ')
      continue
    }
    data[key] = scalar(raw)
  }
  return { data, body: src.slice(m[0].length), hasFrontMatter: true }
}

/** @param {string} raw */
function scalar(raw) {
  const s = raw.trim()
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) { try { return JSON.parse(s) } catch { return s.slice(1, -1) } }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) return s.slice(1, -1).replace(/''/g, "'")
  return s
}

// The head of a "**Why:**" / "How to apply:" line; the text after it is taken with slice. No two `\s*` touch
// (`why\s*(?:\*\*)?\s*:` backtracks quadratically on "why" + spaces) and nothing after the colon can fail.
const SECTION = /^\s*(?:[-*+]\s+)?(?:\*\*|__|\*|_)?(why|how to apply|how to use it|reason)\s*(?:(?:\*\*|__|\*|_)\s*)?:/i

/**
 * Splits a memory body into the main text and its "How to apply" text, dropping "Why:" (the backstory),
 * headings and "Related:/See also:" link lines. Bullet items become sentences.
 * @param {string} body @returns {{ main: string[], how: string[] }}
 */
export function memoryBody(body) {
  /** @type {Record<'main'|'why'|'how', string[]>} */
  const parts = { main: [], why: [], how: [] }
  /** @type {'main'|'why'|'how'} */
  let section = 'main'
  let afterBlank = true
  let fence = false
  for (const line of String(body ?? '').split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) { fence = !fence; continue }
    if (fence) continue
    if (!line.trim()) { afterBlank = true; continue }
    const isBullet = /^\s*(?:[-*+]|\d+[.)])\s+/.test(line)
    // A paragraph, a bullet and the text after "How to apply:" each start a sentence, so they are capitalized:
    // joined, "...reverses it. when writing a migration" would read (and split into sentences) as one sentence.
    const starts = afterBlank || isBullet
    if (afterBlank && !isBullet) section = 'main'
    afterBlank = false
    if (/^\s*#{1,6}\s/.test(line)) continue
    const sec = line.match(SECTION)
    if (sec) {
      section = /^how/i.test(sec[1]) ? 'how' : 'why'
      const rest = line.slice(sec[0].length).replace(/^\s*(?:\*\*|__|\*|_)?/, '').trim()
      if (rest) parts[section].push(capitalize(rest))
      continue
    }
    if (/^\s*(?:related|see also|see)\s*:/i.test(line) || /^\s*(?:[-*+]\s+)?\[\[[^\][]+\]\]\s*$/.test(line)) continue
    let t = line.replace(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, '').replace(/^\s*>\s?/, '').trim()
    if (isBullet && !'.!?:;'.includes(t.slice(-1) || 'x')) t += '.'
    parts[section].push(starts ? capitalize(t) : t)
  }
  const clean = (/** @type {string[]} */ a) => sentences(cleanInline(a.join(' ')))
    .filter((s) => !/^(?:related|see also)\b/i.test(s))
  return { main: clean(parts.main), how: clean(parts.how) }
}

/** @param {string} s */
const isSlug = (s) => /^[a-z0-9]+(?:[-_.][a-z0-9]+)*$/i.test(s) && !/\s/.test(s)

/**
 * Builds a candidate's title and body from one memory file.
 * @param {Record<string, any>} data @param {string} body @param {string} [indexTitle]
 * @returns {{ title: string, body: string }}
 */
export function memoryToLearning(data, body, indexTitle = '') {
  const { main, how } = memoryBody(body)
  const name = typeof data.name === 'string' ? data.name.trim() : ''
  const desc = typeof data.description === 'string' ? data.description.trim() : ''
  const titleSource = (name && !isSlug(name) ? name : '') || desc || main[0] || how[0] ||
    (indexTitle && !isSlug(indexTitle) ? indexTitle : '') || name.replace(/[-_.]+/g, ' ')
  const { title } = titleInfo(titleSource)

  /** @type {string[]} */
  let chosen
  if (!main.length) chosen = how.slice(0, 3)
  else if (how.length && !isImperative(main[0]) && isImperative(how[0])) chosen = [...main.slice(0, 2), how[0]]
  else chosen = main.slice(0, 3)
  if (chosen.length > 1 && normalize(chosen[0]) === normalize(title)) chosen = chosen.slice(1)
  if (chosen.length === 1 && normalize(chosen[0]) === normalize(title)) chosen = []
  return { title, body: takeSentences(chosen) }
}

/** @param {any} data */
const memoryType = (data) => String(data?.metadata?.type ?? data?.type ?? '').trim().toLowerCase()

/**
 * Parses MEMORY.md: titles for linked files, and plain bullets without a link (index-only learnings).
 * Bullets whose links point to missing files are stale index lines and are ignored.
 * @param {string} text @param {string} dir
 * @returns {{ titles: Map<string, string>, plain: string[] }}
 */
export function parseIndex(text, dir) {
  const titles = new Map()
  /** @type {string[]} */
  const plain = []
  /** @type {Set<string>|null} */
  let present = null // the folder is listed once, not checked with a syscall per link
  // Link text and targets cannot contain brackets, so a run of `[` is scanned once, not once per bracket.
  for (const line of String(text ?? '').replace(/\r\n?/g, '\n').split('\n')) {
    const b = line.match(/^\s*[-*+]\s+([\s\S]*)/)
    if (!b) continue
    const links = [...b[1].matchAll(/\[([^\][]+)\]\(([^()\s[\]]+?\.md)\)/g)]
    if (links.length) {
      if (!present) { try { present = new Set(readdirSync(dir)) } catch { present = new Set() } }
      for (const [, title, file] of links) {
        if (!file.includes('/') && present.has(file) && !titles.has(file)) titles.set(file, title.trim())
      }
      continue
    }
    if (/\[\[[^\][]+\]\]/.test(b[1])) continue
    plain.push(b[1])
  }
  return { titles, plain }
}

/** Learning from a plain MEMORY.md bullet: "Title — hook" or one sentence. @param {string} text */
function indexLearning(text) {
  const parts = cleanInline(text).split(/\s+[—–]\s+|\s+-\s+/)
  if (parts.length > 1 && parts[0].split(' ').length >= 2) {
    return { title: titleInfo(parts[0]).title, body: takeSentences(sentences(parts.slice(1).join(' — ')), 2) }
  }
  return splitLearning(text)
}

/**
 * @param {string} root @param {any} config @param {import('./common.js').HashState} state @param {import('./common.js').CollectOpts} [opts]
 * @returns {Promise<import('./common.js').SourceResult>}
 */
export async function collect(root, config, state, opts = {}) {
  /** @type {import('./common.js').RawCandidate[]} */
  const candidates = []
  /** @type {Record<string,string>} */
  const hashes = {}
  let files = 0
  let unchanged = 0
  let skipped = 0
  const dirs = [...new Set(repoRoots(root).map((r) => join(claudeDir(), 'projects', claudeProjectKey(r), 'memory')))]
  for (const dir of dirs) {
    if (!isDir(dir)) continue
    const indexFile = join(dir, 'MEMORY.md')
    const read = readSource(indexFile, state, opts)
    if (read?.tooLarge) skipped++
    const index = read && !read.tooLarge ? read : null
    const { titles, plain } = index ? parseIndex(index.text, dir) : { titles: new Map(), plain: [] }
    if (index) {
      files++
      if (!index.changed) { hashes[indexFile] = index.hash; unchanged++ }
      else if (!takeBudget(state, index.text)) skipped++
      else {
        hashes[indexFile] = index.hash
        for (const text of plain) {
          if (looksPersonal(text)) continue
          const l = indexLearning(text)
          if (l.title) candidates.push({ ...l, scope: ['**'], origin: { tool: 'claude-code', source: 'memory', file: displayPath(indexFile) } })
        }
      }
    }
    let names = []
    try { names = readdirSync(dir).filter((f) => f.endsWith('.md') && !f.startsWith('.') && !/^MEMORY\b/.test(f)).sort() } catch {}
    // First run on a machine: only learnings from the last `capture.backfillDays` days, so an old
    // memory folder doesn't flood the team with hundreds of items. Older files are recorded as seen.
    const firstRun = !state.lastCapture && !opts.force
    const backfillDays = Number(config?.capture?.backfillDays ?? 30)
    const cutoff = firstRun && backfillDays > 0 ? Date.now() - backfillDays * 86_400_000 : 0
    for (const f of names) {
      const file = join(dir, f)
      const src = readSource(file, state, opts)
      if (!src) continue
      if (src.tooLarge) { skipped++; continue }
      files++
      if (!src.changed) { hashes[file] = src.hash; unchanged++; continue }
      if (cutoff) {
        let mtime = 0
        try { mtime = statSync(file).mtimeMs } catch {}
        if (mtime && mtime < cutoff) { hashes[file] = src.hash; unchanged++; continue }
      }
      // Over this run's parse budget: no hash recorded, so the next run reads it.
      if (!takeBudget(state, src.text)) { skipped++; continue }
      hashes[file] = src.hash
      const { data, body } = parseMemory(src.text)
      if (!KEEP_TYPES.has(memoryType(data))) continue
      if (looksPersonal([f, data.name, data.description].filter(Boolean).join(' '))) continue
      const l = memoryToLearning(data, body, titles.get(f))
      if (!l.title) continue
      candidates.push({ ...l, scope: ['**'], origin: { tool: 'claude-code', source: 'memory', file: displayPath(file) } })
    }
  }
  return { candidates, hashes, files, unchanged, ...skippedNote(skipped) }
}
