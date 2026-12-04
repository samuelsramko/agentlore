// Lint check "file": files under .agentlore/ that agentlore never reads. Compile, the SessionStart hook and promote
// skip a symlink (it could point outside the repo), anything that is not a regular file, and a rule or decision over
// 64 KB; promote also refuses to commit while any symlink sits under .agentlore/. Without this check such a file
// passes lint and silently goes missing from every agent's context, or blocks promote for the whole team.
import { listSkipped, NOT_REGULAR, SYMLINK_NOT_ALLOWED, TOO_LARGE } from '../model.js'

/** What to do about each reason. */
const FIX = /** @type {Record<string, string>} */ ({
  [SYMLINK_NOT_ALLOWED]: 'agentlore never reads through a link under .agentlore/, and promote refuses to commit for everyone while it is there; replace the link with a regular file',
  [NOT_REGULAR]: 'compile and the SessionStart hook skip it; remove it or make it a regular .md file',
  [TOO_LARGE]: 'compile and the SessionStart hook skip it; a rule body is at most 1,200 characters, so shorten it or split it',
})

/**
 * @param {string} root
 * @returns {import('./schema.js').Finding[]}
 */
export function checkFiles(root) {
  return listSkipped(root).map((s) => {
    const file = s.rel.replace(/\\/g, '/')
    const fix = file.startsWith('.agentlore/confirmations/') && s.reason !== SYMLINK_NOT_ALLOWED
      ? 'agentlore skips it, so its author is not counted; a confirmation is a small .md file holding an author and a date'
      : FIX[s.reason] || 'agentlore skips it'
    return { id: 'file', severity: /** @type {const} */ ('error'), file, message: `${s.reason}: ${fix}` }
  })
}
