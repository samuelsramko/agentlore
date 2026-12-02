// Private per-repo inbox and state under $AGENTLORE_HOME/state/<repoKey>/. See SPEC.md "Local state".
import { existsSync, readdirSync, rmSync, readFileSync, writeFileSync, appendFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { stateDir } from './paths.js'
import { ensurePrivateDir, nowIso, readJson, writeJson } from './util.js'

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

/** Takes the background lock; false if another live run holds it (stale after 10 min). @param {string} root */
export function acquireLock(root) {
  const file = join(stateDir(root), 'lock')
  const cur = readJson(file, null)
  if (cur && Date.now() - Date.parse(cur.ts) < 10 * 60_000) {
    try { process.kill(cur.pid, 0); return false } catch {}
  }
  writeJson(file, { pid: process.pid, ts: nowIso() }, 0o600)
  return readJson(file, null)?.pid === process.pid
}

/** @param {string} root */
export const releaseLock = (root) => rmSync(join(stateDir(root), 'lock'), { force: true })
