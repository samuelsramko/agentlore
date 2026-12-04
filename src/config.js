import { join } from 'node:path'
import { agentloreHome, configFile } from './paths.js'
import { readJson } from './util.js'

export const TARGETS = ['claude', 'agents', 'cursor', 'copilot', 'windsurf']

export const DEFAULTS = Object.freeze({
  version: 1,
  targets: ['claude', 'agents'],
  budget: { maxLines: 200 },
  capture: {
    // claude-local (CLAUDE.local.md, personal preferences) is opt-in: add it to capture.sources to read it.
    sources: ['claude-memory', 'codex', 'cursor-local'],
    transcripts: false,
    includeUserLevel: false,
    backfillDays: 30,
  },
  promote: {
    auto: true,
    minIntervalHours: 24,
    base: 'main',
    branchPrefix: 'agentlore/',
    draft: true,
    labels: ['agentlore'],
    maxPerPr: 15,
  },
  prune: { expireDays: 180 },
  hooks: { gitPostCommit: false },
})

/** @param {any} a @param {any} b */
function merge(a, b) {
  if (Array.isArray(b) || typeof b !== 'object' || b === null) return b === undefined ? a : b
  const out = { ...(a && typeof a === 'object' && !Array.isArray(a) ? a : {}) }
  for (const [k, v] of Object.entries(b)) out[k] = merge(out[k], v)
  return out
}

// --- per-developer opt-in for private data -----------------------------------------------------------------------
// `capture.transcripts` and `capture.includeUserLevel` read a developer's private data (session transcripts,
// ~/.claude/CLAUDE.md, ~/.codex/AGENTS.md). The shared .agentlore/config.json is changed by one merged PR, so it alone
// never turns them on: each developer also opts in on their own machine, in $AGENTLORE_HOME/config.json
// (`{ "capture": { "transcripts": true } }`) or with AGENTLORE_TRANSCRIPTS=1 / AGENTLORE_INCLUDE_USER_LEVEL=1.

/** The private-data flags, and the environment variable that opts in to (=1) or out of (=0) each one on this machine. */
export const PRIVACY_FLAGS = Object.freeze({ transcripts: 'AGENTLORE_TRANSCRIPTS', includeUserLevel: 'AGENTLORE_INCLUDE_USER_LEVEL' })

/** This developer's own settings: $AGENTLORE_HOME/config.json (never committed). */
export const localConfigFile = () => join(agentloreHome(), 'config.json')

/** @param {string} key */
function localOptIn(key) {
  const env = String(process.env[/** @type {Record<string, string>} */ (PRIVACY_FLAGS)[key]] ?? '').trim().toLowerCase()
  if (['1', 'true', 'yes', 'on'].includes(env)) return true
  if (['0', 'false', 'no', 'off'].includes(env)) return false
  return readJson(localConfigFile(), null)?.capture?.[key] === true
}

/**
 * Whether a private-data capture flag is in effect: true only when the team config enables it AND this developer
 * opted in locally. Sources that read private data must check their flag through this.
 * @param {any} config @param {'transcripts'|'includeUserLevel'} key
 */
export function privacyOptIn(config, key) {
  return config?.capture?.[key] === true && localOptIn(key)
}

/**
 * Loads .agentlore/config.json over the defaults. The private-data flags hold their effective value (see
 * `privacyOptIn`), so a caller that reads `config.capture.transcripts` directly is safe too.
 * @param {string} root
 */
export function loadConfig(root) {
  const file = root ? readJson(configFile(root), null) : null
  const cfg = merge(structuredClone(DEFAULTS), file || {})
  cfg.targets = (Array.isArray(cfg.targets) ? cfg.targets : []).filter((t) => TARGETS.includes(t))
  for (const key of /** @type {Array<'transcripts'|'includeUserLevel'>} */ (Object.keys(PRIVACY_FLAGS))) {
    if (cfg.capture && typeof cfg.capture === 'object') cfg.capture[key] = privacyOptIn(cfg, key)
  }
  return /** @type {typeof DEFAULTS & Record<string, any>} */ (cfg)
}

/** @param {string} root */
export const hasConfig = (root) => readJson(configFile(root), null) !== null
