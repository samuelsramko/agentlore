// Source "claude-local": <root>/CLAUDE.local.md, plus <claudeDir>/CLAUDE.md when capture.includeUserLevel is true.
// Bullet items and short paragraphs become candidates; the agentlore block itself is skipped.
//
// Off by default (not in the default capture.sources): CLAUDE.local.md is where a developer keeps personal
// preferences. When a team turns it on, items written in the first person ("before asking me to review") are still
// skipped: they describe one developer, not the team.
import { join } from 'node:path'
import { privacyOptIn } from '../config.js'
import { claudeDir } from '../paths.js'
import { displayPath, extractItems, firstPerson, readSource, skippedNote, splitLearning, takeBudget } from './common.js'

export const id = 'claude-local'

/**
 * Candidates from one local instruction file (shared with the codex source), without first-person items.
 * @param {string} text @param {import('./common.js').Origin} origin @returns {import('./common.js').RawCandidate[]}
 */
export function itemsToCandidates(text, origin) {
  return extractItems(text).filter((t) => !firstPerson(t))
    .map((t) => ({ ...splitLearning(t), scope: ['**'], origin })).filter((c) => c.title)
}

/**
 * @param {string} root @param {any} config @param {import('./common.js').HashState} state @param {import('./common.js').CollectOpts} [opts]
 * @returns {Promise<import('./common.js').SourceResult>}
 */
export async function collect(root, config, state, opts = {}) {
  const list = [{ file: join(root, 'CLAUDE.local.md'), source: 'local' }]
  // Team config AND this developer's local opt-in ($AGENTLORE_HOME/config.json or AGENTLORE_INCLUDE_USER_LEVEL=1).
  if (privacyOptIn(config, 'includeUserLevel')) list.push({ file: join(claudeDir(), 'CLAUDE.md'), source: 'user' })
  /** @type {import('./common.js').RawCandidate[]} */
  const candidates = []
  /** @type {Record<string,string>} */
  const hashes = {}
  let files = 0
  let unchanged = 0
  let skipped = 0
  for (const { file, source } of list) {
    const src = readSource(file, state, opts)
    if (!src) continue
    if (src.tooLarge) { skipped++; continue }
    files++
    if (!src.changed) { hashes[file] = src.hash; unchanged++; continue }
    if (!takeBudget(state, src.text)) { skipped++; continue }
    hashes[file] = src.hash
    candidates.push(...itemsToCandidates(src.text, { tool: 'claude-code', source, file: displayPath(file, root) }))
  }
  return { candidates, hashes, files, unchanged, ...skippedNote(skipped) }
}
