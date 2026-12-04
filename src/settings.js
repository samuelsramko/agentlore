// agentlore's entries in .claude/settings.json: which commands are ours, and minimal text edits that add, upgrade or
// remove them. The file is never reserialized: every byte outside agentlore's own hook entries stays as the user wrote
// it (CRLF line endings, number spellings such as 1.0 or 12345678901234567890, duplicate keys, empty arrays, key
// order, indentation). After editing, the result must parse to exactly the expected data, or the edit is refused.
import { isDeepStrictEqual } from 'node:util'
import { PACKAGE } from './cli.js'

export const SETTINGS = '.claude/settings.json'
/** Claude Code event -> `agentlore hook` subcommand. */
export const HOOK_EVENTS = /** @type {const} */ ([['SessionStart', 'session-start'], ['SessionEnd', 'session-end']])
/** PACKAGE as a regular expression source (it holds '@' and '/'). */
const PKG = PACKAGE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
/**
 * The package in a version pin: PACKAGE, or the unscoped `agentlore` that builds before the scoped npm name wrote (no
 * npm package of ours has that name, so init rewrites those pins to PACKAGE).
 */
const PINNED = `(?:${PKG}|(?<![\\w@/.-])agentlore)`
/** Our own hook entries: "agentlore hook" (the command or bin/agentlore.js) or PACKAGE, with an optional version pin, in any wrapping. */
export const OWN_HOOK = new RegExp(`(?:${PKG}|\\bagentlore)(?:@\\S+|\\.js)?\\s+hook\\b`)
const PIN = new RegExp(`${PINNED}@(\\d+\\.\\d+\\.\\d+[0-9A-Za-z.+-]*)`, 'g')
/** The project's own agentlore (a devDependency), as the local-first hook command runs it. */
const LOCAL_BIN = '"$CLAUDE_PROJECT_DIR/node_modules/.bin/agentlore"'
/** The commands init installs, now and in earlier versions (the npx one also without the silencing wrapper). */
const INSTALLED = [
  new RegExp(String.raw`^npx -y ${PINNED}@(?<ver>\S+) hook (?<sub>session-start|session-end)(?: 2>\/dev\/null \|\| true)?$`),
  new RegExp(String.raw`^if \[ -x "\$CLAUDE_PROJECT_DIR\/node_modules\/\.bin\/agentlore" \]; then "\$CLAUDE_PROJECT_DIR\/node_modules\/\.bin\/agentlore" hook (?<sub>session-start|session-end); else npx -y ${PINNED}@(?<ver>[^\s;]+) hook \k<sub>; fi 2>\/dev\/null \|\| true$`),
]

/**
 * The command init installs for one hook. `2>/dev/null || true` keeps a failing `npx` (offline, registry down) silent
 * and exit 0, so Claude Code never shows a "hook failed" notice; stdout is untouched, so SessionStart's JSON still
 * reaches Claude Code. (Claude Code runs shell-form hooks with sh, or Git Bash on Windows.)
 * With `local` (PACKAGE is a dependency in the repo's package.json) the command runs the installed
 * node_modules/.bin/agentlore when it is there, about 50 ms instead of npx's 0.2 to 0.8 s and no registry lookup,
 * and falls back to the pinned npx (a fresh clone before `npm install`, or CLAUDE_PROJECT_DIR unset).
 * @param {string} ver @param {string} sub @param {boolean} [local]
 */
export const hookCommand = (ver, sub, local = false) => local
  ? `if [ -x ${LOCAL_BIN} ]; then ${LOCAL_BIN} hook ${sub}; else npx -y ${PACKAGE}@${ver} hook ${sub}; fi 2>/dev/null || true`
  : `npx -y ${PACKAGE}@${ver} hook ${sub} 2>/dev/null || true`

/** True when version a is newer than b (numeric major.minor.patch). @param {string} a @param {string} b */
export function newer(a, b) {
  const pa = a.split('.').map((n) => parseInt(n, 10) || 0)
  const pb = b.split('.').map((n) => parseInt(n, 10) || 0)
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) > (pb[i] ?? 0)
  return false
}

/**
 * Moves every PACKAGE@x.y.z pin forward to ver (never backward); a pin on the unscoped name (see PINNED) becomes PACKAGE.
 * @param {string} text @param {string} ver
 */
export const bumpPins = (text, ver) => text.replace(PIN, (_, v) => `${PACKAGE}@${newer(ver, v) ? ver : v}`)

/**
 * Every version pin in a command: the version, and whether it pins the unscoped name `agentlore` (see PINNED).
 * @param {string} cmd @returns {Array<{ ver: string, unscoped: boolean }>}
 */
export const hookPins = (cmd) => [...String(cmd).matchAll(PIN)].map((m) => ({ ver: m[1], unscoped: !m[0].startsWith(`${PACKAGE}@`) }))

/** The version and subcommand of a command init installed (any shape), or null for anything else. @param {string} cmd */
export function parseInstalled(cmd) {
  for (const re of INSTALLED) {
    const g = cmd.match(re)?.groups
    if (g) return { ver: g.ver, sub: g.sub }
  }
  return null
}

/**
 * What an own hook command should become: an installed command (any earlier shape) gets the current shape (npx, or
 * local-first with `local`) and version, unless a newer agentlore installed it; anything else (a hand-written command)
 * and a newer agentlore's command only get their pins moved forward (see bumpPins).
 * @param {string} cmd @param {string} ver @param {boolean} [local]
 */
export function upgradeCommand(cmd, ver, local = false) {
  const m = parseInstalled(cmd)
  return m && !newer(m.ver, ver) ? hookCommand(ver, m.sub, local) : bumpPins(cmd, ver)
}

/** @param {any} v @returns {v is Record<string, any>} */
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
/** @param {any} h */
const isOwn = (h) => isObject(h) && typeof h.command === 'string' && OWN_HOOK.test(h.command)
/** @param {string} ver @param {string} sub @param {boolean} local */
const group = (ver, sub, local) => ({ hooks: [{ type: 'command', command: hookCommand(ver, sub, local), timeout: 15 }] })

// --- the data-level changes (the expected result of the text edits) --------------------------------------------------

/**
 * Adds the agentlore SessionStart/SessionEnd hooks, or upgrades our existing entries. Everything else is kept.
 * Throws when "hooks" or an event entry has the wrong type.
 * @param {Record<string, any>} settings @param {string} ver @param {boolean} [local] @returns {boolean} changed
 */
export function mergeHooks(settings, ver, local = false) {
  let changed = false
  if (settings.hooks == null) { settings.hooks = {}; changed = true }
  if (!isObject(settings.hooks)) throw new Error('"hooks" is not an object')
  for (const [event, sub] of HOOK_EVENTS) {
    if (settings.hooks[event] == null) { settings.hooks[event] = []; changed = true }
    const groups = settings.hooks[event]
    if (!Array.isArray(groups)) throw new Error(`"hooks.${event}" is not a list`)
    const own = groups.flatMap((g) => (isObject(g) && Array.isArray(g.hooks) ? g.hooks : [])).filter(isOwn)
    if (!own.length) { groups.push(group(ver, sub, local)); changed = true }
    for (const h of own) {
      const next = upgradeCommand(h.command, ver, local)
      if (next !== h.command) { h.command = next; changed = true }
    }
  }
  return changed
}

/**
 * Removes our hook entries. A group, an event list or "hooks" itself is removed only when removing our entry left it
 * empty; empty lists and groups the user wrote stay.
 * @param {Record<string, any>} data @returns {number} entries removed
 */
export function dropHooks(data) {
  if (!isObject(data) || !isObject(data.hooks)) return 0
  let removed = 0
  for (const event of Object.keys(data.hooks)) {
    const groups = data.hooks[event]
    if (!Array.isArray(groups)) continue
    for (let gi = 0; gi < groups.length; gi++) {
      const g = groups[gi]
      if (!isObject(g) || !Array.isArray(g.hooks)) continue
      for (let hi = 0; hi < g.hooks.length; hi++) {
        if (!isOwn(g.hooks[hi])) continue
        removed++
        if (g.hooks.length > 1) { g.hooks.splice(hi--, 1); continue }
        if (groups.length > 1) { groups.splice(gi--, 1); break }
        if (Object.keys(data.hooks).length > 1) { delete data.hooks[event]; break }
        delete data.hooks
        return removed
      }
      if (!data.hooks[event]) break
    }
  }
  return removed
}

// --- a JSON reader that keeps positions -------------------------------------------------------------------------------

/**
 * @typedef {{ type: 'object', start: number, end: number, members: Member[] }} ObjectNode
 * @typedef {{ type: 'array', start: number, end: number, items: Node[] }} ArrayNode
 * @typedef {{ type: 'scalar', start: number, end: number }} ScalarNode
 * @typedef {ObjectNode | ArrayNode | ScalarNode} Node
 * @typedef {{ key: string, start: number, keyEnd: number, value: Node }} Member
 */

/** Parses JSON that JSON.parse already accepted, keeping the start and end offset of every value. @param {string} text @returns {Node} */
function tree(text) {
  let i = 0
  const ws = () => { while (i < text.length && ' \t\n\r'.includes(text[i])) i++ }
  const str = () => {
    const s = i++
    while (text[i] !== '"') i += text[i] === '\\' ? 2 : 1
    i++
    return /** @type {string} */ (JSON.parse(text.slice(s, i)))
  }
  /** @returns {Node} */
  const value = () => {
    ws()
    const start = i
    if (text[i] === '{') {
      i++
      /** @type {Member[]} */
      const members = []
      ws()
      if (text[i] === '}') { i++; return { type: 'object', start, end: i, members } }
      for (;;) {
        ws()
        const ks = i
        const key = str()
        const keyEnd = i
        ws()
        i++ // :
        members.push({ key, start: ks, keyEnd, value: value() })
        ws()
        if (text[i++] === '}') return { type: 'object', start, end: i, members }
      }
    }
    if (text[i] === '[') {
      i++
      /** @type {Node[]} */
      const items = []
      ws()
      if (text[i] === ']') { i++; return { type: 'array', start, end: i, items } }
      for (;;) {
        items.push(value())
        ws()
        if (text[i++] === ']') return { type: 'array', start, end: i, items }
      }
    }
    if (text[i] === '"') { str(); return { type: 'scalar', start, end: i } }
    while (i < text.length && !',]} \t\n\r'.includes(text[i])) i++
    return { type: 'scalar', start, end: i }
  }
  return value()
}

/** The member JSON.parse keeps for `key` (the last one). @param {Node} node @param {string} key */
const member = (node, key) => (node.type === 'object' ? node.members.filter((m) => m.key === key).at(-1) : undefined)

/** @param {string} text @param {Node} node */
const valueOf = (text, node) => JSON.parse(text.slice(node.start, node.end))

/**
 * @typedef {{ eol: string, unit: string, compact: boolean }} Style
 */

/** @param {string} text @returns {Style} */
function styleOf(text) {
  return {
    eol: text.includes('\r\n') ? '\r\n' : '\n',
    unit: text.match(/\n([ \t]+)["{[\]}]/)?.[1] || '  ',
    // A one-line file keeps its one-line layout; an empty "{}" has none to keep and gets the usual 2-space layout.
    compact: !text.trim().includes('\n') && text.trim().length > 2,
  }
}

/** Leading whitespace of the line holding `pos`. @param {string} text @param {number} pos */
function indentAt(text, pos) {
  const from = text.lastIndexOf('\n', pos - 1) + 1
  return /** @type {RegExpMatchArray} */ (text.slice(from, pos).match(/^[ \t]*/))[0]
}

/** JSON for `value`, its later lines indented by `indent`. @param {any} value @param {string} indent @param {Style} st @param {boolean} compact */
const render = (value, indent, st, compact) =>
  compact ? JSON.stringify(value) : JSON.stringify(value, null, st.unit).split('\n').join(st.eol + indent)

/** @param {ObjectNode | ArrayNode} node */
const entriesOf = (node) => (node.type === 'object' ? node.members : node.items)
/** @param {Member | Node} e */
const endOf = (e) => ('value' in e ? e.value.end : e.end)

/**
 * Inserts an entry at the end of an object (`key` given) or array, in the container's own layout.
 * @param {string} text @param {ObjectNode | ArrayNode} node @param {string | null} key @param {any} value @param {Style} st
 */
function append(text, node, key, value, st) {
  const entries = entriesOf(node)
  const colon = () => {
    const m = node.type === 'object' ? node.members[0] : undefined
    const between = m ? text.slice(m.keyEnd, m.value.start) : ''
    return m && !between.includes('\n') ? between : st.compact ? ':' : ': '
  }
  /** @param {string} indent @param {boolean} compact */
  const entry = (indent, compact) => (key === null ? '' : JSON.stringify(key) + colon()) + render(value, indent, st, compact)
  if (!entries.length) {
    if (st.compact) return text.slice(0, node.start + 1) + entry('', true) + text.slice(node.end - 1)
    const outer = indentAt(text, node.start)
    const inner = outer + st.unit
    return text.slice(0, node.start + 1) + st.eol + inner + entry(inner, false) + st.eol + outer + text.slice(node.end - 1)
  }
  const at = endOf(entries[entries.length - 1])
  if (text.slice(node.start, entries[0].start).includes('\n')) {
    const indent = indentAt(text, entries[0].start)
    return text.slice(0, at) + ',' + st.eol + indent + entry(indent, false) + text.slice(at)
  }
  return text.slice(0, at) + (st.compact ? ',' : ', ') + entry('', true) + text.slice(at)
}

/** Removes entry `k` of an object or array with its separator. @param {string} text @param {ObjectNode | ArrayNode} node @param {number} k */
function removeAt(text, node, k) {
  const entries = entriesOf(node)
  if (entries.length === 1) return text.slice(0, node.start + 1) + text.slice(node.end - 1)
  if (k > 0) return text.slice(0, endOf(entries[k - 1])) + text.slice(endOf(entries[k]))
  return text.slice(0, entries[0].start) + text.slice(entries[1].start)
}

/** @param {string} text @param {Node} node @param {any} value @param {Style} st */
const replace = (text, node, value, st) => text.slice(0, node.start) + render(value, indentAt(text, node.start), st, st.compact) + text.slice(node.end)

/**
 * Our hook objects inside one event list, with their `command` value nodes.
 * @param {string} text @param {ArrayNode} groups @returns {Array<{ gi: number, hi: number, hooks: ArrayNode, command: Node, cmd: string }>}
 */
function ownHooks(text, groups) {
  const out = []
  for (const [gi, g] of groups.items.entries()) {
    const hm = member(g, 'hooks')
    if (!hm || hm.value.type !== 'array') continue
    for (const [hi, h] of hm.value.items.entries()) {
      if (h.type !== 'object' || !isOwn(valueOf(text, h))) continue
      const c = /** @type {Member} */ (member(h, 'command'))
      out.push({ gi, hi, hooks: hm.value, command: c.value, cmd: valueOf(text, c.value) })
    }
  }
  return out
}

/**
 * One edit toward installing the hooks, or null when nothing is left to do.
 * @param {string} text @param {string} ver @param {boolean} local @returns {string | null}
 */
function installStep(text, ver, local) {
  const st = styleOf(text)
  const root = /** @type {ObjectNode} */ (tree(text))
  const hm = member(root, 'hooks')
  /** @type {Record<string, any>} */
  const fresh = {}
  for (const [event, sub] of HOOK_EVENTS) fresh[event] = [group(ver, sub, local)]
  if (!hm) return append(text, root, 'hooks', fresh, st)
  if (hm.value.type === 'scalar') return replace(text, hm.value, fresh, st) // "hooks": null
  if (hm.value.type !== 'object') return null
  for (const [event, sub] of HOOK_EVENTS) {
    const em = member(hm.value, event)
    if (!em) return append(text, hm.value, event, [group(ver, sub, local)], st)
    if (em.value.type === 'scalar') return replace(text, em.value, [group(ver, sub, local)], st) // "SessionStart": null
    if (em.value.type !== 'array') return null
    const own = ownHooks(text, em.value)
    if (!own.length) return append(text, em.value, null, group(ver, sub, local), st)
    for (const o of own) {
      const next = upgradeCommand(o.cmd, ver, local)
      if (next !== o.cmd) return text.slice(0, o.command.start) + JSON.stringify(next) + text.slice(o.command.end)
    }
  }
  return null
}

/** One edit removing one of our hook entries, or null when none is left. @param {string} text @returns {string | null} */
function removeStep(text) {
  const root = /** @type {ObjectNode} */ (tree(text))
  const hm = member(root, 'hooks')
  if (!hm || hm.value.type !== 'object') return null
  const hooks = hm.value
  for (const em of hooks.members) {
    if (member(hooks, em.key) !== em || em.value.type !== 'array') continue
    const groups = em.value
    const own = ownHooks(text, groups)[0]
    if (!own) continue
    if (own.hooks.items.length > 1) return removeAt(text, own.hooks, own.hi)
    if (groups.items.length > 1) return removeAt(text, groups, own.gi)
    if (hooks.members.length > 1) return removeAt(text, hooks, hooks.members.indexOf(em))
    return removeAt(text, root, root.members.indexOf(hm))
  }
  return null
}

/** @param {string} text @param {(body: string) => string | null} step */
function edit(text, step) {
  const bom = text.startsWith('﻿') ? '﻿' : ''
  let body = text.slice(bom.length)
  for (let n = 0; n < 50; n++) {
    const next = step(body)
    if (next === null) break
    body = next
  }
  return bom + body
}

/** @param {string} text */
function parseObject(text) {
  let data
  try { data = JSON.parse(text.replace(/^﻿/, '')) } catch { throw new Error('is not valid JSON') }
  if (!isObject(data)) throw new Error('is not a JSON object')
  return data
}

export const REFUSED = 'could not be edited without rewriting it (unusual formatting or duplicate keys)'

/**
 * The new text of .claude/settings.json with agentlore's hooks added or upgraded, or null when nothing changes.
 * `current` is the file's text, or null when it does not exist. With `local`, the commands run the repo's own
 * node_modules/.bin/agentlore first (see `hookCommand`). Throws (with a message to show after the file name) when the
 * file is broken or cannot be edited safely.
 * @param {string | null} current @param {string} ver @param {{ local?: boolean }} [opts] @returns {string | null}
 */
export function installHooks(current, ver, opts = {}) {
  const local = Boolean(opts.local)
  if (current === null || !current.replace(/^﻿/, '').trim()) {
    const data = {}
    mergeHooks(data, ver, local)
    return JSON.stringify(data, null, 2) + '\n'
  }
  const expected = parseObject(current)
  if (!mergeHooks(expected, ver, local)) return null
  const next = edit(current, (body) => installStep(body, ver, local))
  let got
  try { got = JSON.parse(next.replace(/^﻿/, '')) } catch {}
  if (!isDeepStrictEqual(got, expected)) throw new Error(REFUSED)
  return next
}

/**
 * The new text of .claude/settings.json without agentlore's hook entries, or null when it has none (or is not valid
 * JSON). Throws when they cannot be removed without rewriting the file.
 * @param {string} current @returns {string | null}
 */
export function removeHooks(current) {
  let expected
  try { expected = parseObject(current) } catch { return null }
  if (!dropHooks(expected)) return null
  const next = edit(current, removeStep)
  let got
  try { got = JSON.parse(next.replace(/^﻿/, '')) } catch {}
  if (!isDeepStrictEqual(got, expected)) throw new Error(REFUSED)
  return next
}
