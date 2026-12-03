// Private per-repo inbox and state under $AGENTLORE_HOME/state/<repoKey>/. See SPEC.md "Local state".
import { randomBytes } from 'node:crypto'
import { closeSync, existsSync, openSync, readdirSync, renameSync, rmSync, readFileSync, writeFileSync, writeSync, appendFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { stateDir } from './paths.js'
import { ensurePrivateDir, nowIso, pidAlive, readJson, writeJson } from './util.js'

/**
 * @typedef {{ fingerprint: string, kind: 'rule'|'decision', title: string, body: string, scope: string[],
 *   author: string, origin: { tool: string, source: string, file?: string }, capturedAt: string, redactions: number }} Candidate
 * @typedef {{ lastCapture?: string, sourceHashes: Record<string,string>, lastPromote?: string, promoted: string[], openPr?: string }} State
 */

/** @param {string} root */
const inboxDir = (root) => ensurePrivateDir(join(stateDir(root), 'inbox'))

/** @param {string} root @returns {Candidate[]} oldest first */
export function listCandidates(root) {
  const dir = inboxDir(root)
  return readdirSync(dir).filter((f) => f.endsWith('.json'))
    .map((f) => readJson(join(dir, f), null)).filter(Boolean)
    .sort((a, b) => String(a.capturedAt).localeCompare(String(b.capturedAt)))
}

/** Adds a candidate; returns false if one with the same fingerprint exists. @param {string} root @param {Candidate} c */
export function addCandidate(root, c) {
  const file = join(inboxDir(root), `${c.fingerprint}.json`)
  if (existsSync(file)) return false
  writeJson(file, c, 0o600)
  return true
}

/** @param {string} root @param {string[]} fingerprints */
export function removeCandidates(root, fingerprints) {
  const dir = inboxDir(root)
  for (const fp of fingerprints) rmSync(join(dir, `${fp}.json`), { force: true })
}

/** @param {string} root @returns {State} */
export function loadState(root) {
  const s = readJson(join(stateDir(root), 'state.json'), null) || {}
  return { sourceHashes: {}, promoted: [], ...s }
}

/** @param {string} root @param {State} state */
export const saveState = (root, state) => writeJson(join(stateDir(root), 'state.json'), state, 0o600)

/** Appends one line to log.jsonl (never candidate text), capped at 1,000 lines. @param {string} root @param {Record<string, any>} entry */
export function logRun(root, entry) {
  const file = join(stateDir(root), 'log.jsonl')
  appendFileSync(file, JSON.stringify({ ts: nowIso(), ...entry }) + '\n', { mode: 0o600 })
  try {
    if (statSync(file).size > 200_000) {
      const lines = readFileSync(file, 'utf8').trim().split('\n').slice(-1000)
      writeFileSync(file, lines.join('\n') + '\n', { mode: 0o600 })
    }
  } catch {}
}

// --- the background lock ----------------------------------------------------------------------------------------
// Created with O_EXCL ('wx'), so exactly one of any number of concurrent runs gets it. A stale lock (its pid is dead,
// or it is older than 10 minutes) is replaced by renaming a temp lock over it, under a short-lived `lock.takeover`
// guard (also O_EXCL) and only if the lock still holds what was judged stale, so two runs never both take it over.

const LOCK_STALE_MS = 10 * 60_000
/** An unreadable lock (being written, or left by a crash mid-write) is stale after this long. */
const BROKEN_LOCK_MS = 30_000
/** A takeover guard left by a crash is removed after this long. */
const GUARD_STALE_MS = 30_000
/** Tokens of the locks this process holds, by lock file. @type {Map<string, string>} */
const held = new Map()

/** @param {string} root */
export const lockFile = (root) => join(stateDir(root), 'lock')

/** @param {string} file @returns {{ raw: string, data: any, mtimeMs: number } | null} null when there is no lock */
function readLock(file) {
  let raw
  try { raw = readFileSync(file, 'utf8') } catch (e) { if (/** @type {any} */ (e)?.code === 'ENOENT') return null; throw e }
  let data = null
  try { data = JSON.parse(raw) } catch {}
  let mtimeMs = Date.now()
  try { mtimeMs = statSync(file).mtimeMs } catch {}
  return { raw, data, mtimeMs }
}

/** @param {{ data: any, mtimeMs: number }} lock */
function isStale(lock) {
  const ts = Date.parse(lock.data?.ts)
  if (!lock.data || !Number.isInteger(lock.data.pid) || Number.isNaN(ts)) return Date.now() - lock.mtimeMs > BROKEN_LOCK_MS
  return Date.now() - ts >= LOCK_STALE_MS || !pidAlive(lock.data.pid)
}

/**
 * Replaces a stale lock whose content is still `seen` with `body`, atomically, under the takeover guard.
 * @param {string} file @param {string} seen @param {string} body @returns {boolean}
 */
function takeOver(file, seen, body) {
  const guard = `${file}.takeover`
  let fd
  try { fd = openSync(guard, 'wx', 0o600) } catch (e) {
    if (/** @type {any} */ (e)?.code === 'EEXIST') {
      try { if (Date.now() - statSync(guard).mtimeMs > GUARD_STALE_MS) rmSync(guard, { force: true }) } catch {}
    }
    return false
  }
  try {
    let now = null
    try { now = readFileSync(file, 'utf8') } catch {}
    if (now !== seen) return false // released or taken over since we looked
    const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
    writeFileSync(tmp, body, { mode: 0o600 })
    renameSync(tmp, file)
    return true
  } finally {
    try { closeSync(fd) } catch {}
    rmSync(guard, { force: true })
  }
}

/** Takes the background lock; false if another live run holds it (stale after 10 min or when its pid is dead). @param {string} root */
export function acquireLock(root) {
  const file = lockFile(root)
  const token = randomBytes(8).toString('hex')
  const body = JSON.stringify({ pid: process.pid, ts: nowIso(), token }) + '\n'
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = openSync(file, 'wx', 0o600)
      try { writeSync(fd, body) } finally { closeSync(fd) }
      held.set(file, token)
      return true
    } catch (e) { if (/** @type {any} */ (e)?.code !== 'EEXIST') throw e }
    const cur = readLock(file)
    if (!cur) continue // released in between: try to create it again
    if (!isStale(cur)) return false
    if (takeOver(file, cur.raw, body)) { held.set(file, token); return true }
  }
  return false
}

/** Releases the lock, but only while it is still ours (a run that outlived its lock never removes another run's). @param {string} root */
export function releaseLock(root) {
  const file = lockFile(root)
  const token = held.get(file)
  held.delete(file)
  if (!token) return
  try {
    const cur = readLock(file)
    if (cur?.data?.pid === process.pid && cur.data.token === token) rmSync(file, { force: true })
  } catch {}
}
