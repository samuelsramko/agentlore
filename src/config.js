import { configFile } from './paths.js'
import { readJson } from './util.js'

export const TARGETS = ['claude', 'agents', 'cursor', 'copilot', 'windsurf']

export const DEFAULTS = Object.freeze({
  version: 1,
  targets: ['claude', 'agents'],
  budget: { maxLines: 200 },
  capture: {
    sources: ['claude-memory', 'claude-local', 'codex', 'cursor-local'],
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

/** Loads .agentlore/config.json over the defaults. @param {string} root */
export function loadConfig(root) {
  const file = root ? readJson(configFile(root), null) : null
  const cfg = merge(structuredClone(DEFAULTS), file || {})
  cfg.targets = (cfg.targets || []).filter((t) => TARGETS.includes(t))
  return /** @type {typeof DEFAULTS & Record<string, any>} */ (cfg)
}

/** @param {string} root */
export const hasConfig = (root) => readJson(configFile(root), null) !== null
