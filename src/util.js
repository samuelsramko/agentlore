import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync, chmodSync, existsSync, lstatSync, readlinkSync, realpathSync, writeSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { spawnSync } from 'node:child_process'

/** @param {string} s */
export const sha1 = (s) => createHash('sha1').update(String(s)).digest('hex')

/** Lowercase, strip markdown and punctuation, collapse whitespace. @param {string} s */
export function normalize(s) {
  return String(s ?? '')
    .toLowerCase()
    .replace(/[`*_~>#\[\]()]/g, ' ')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Fingerprint of a learning (title + body). @param {string} title @param {string} body */
export const fingerprint = (title, body) => sha1(normalize(`${title} ${body}`))

/** Jaccard similarity of word sets (words of 3+ chars). @param {string} a @param {string} b */
export function similarity(a, b) {
  const wa = new Set(normalize(a).split(' ').filter((w) => w.length > 2))
  const wb = new Set(normalize(b).split(' ').filter((w) => w.length > 2))
  if (!wa.size || !wb.size) return 0
  let inter = 0
  for (const w of wa) if (wb.has(w)) inter++
  return inter / (wa.size + wb.size - inter)
}

/** Learnings at least this similar (Jaccard of word sets on title + body) are the same learning. */
export const SIMILAR = 0.8

// Words that do not change what a title says; dropped before two titles are compared.
const TITLE_STOP = new Set('a an the to of in on for and or with by at from into is are be this that these those it its your our you we'.split(' '))
// A negation flips a title's meaning however close its words are to another title.
const NEGATION = /\b(?:never|not|no|nor|avoid|without|cannot|dont|doesnt|didnt|isnt|arent|shouldnt|mustnt|\w+n[’']t)\b/i

/** Plural to singular, lightly: tests -> test, policies -> policy (status -> statu on both sides alike). @param {string} w */
const stem = (w) => (w.length > 4 && w.endsWith('ies') ? `${w.slice(0, -3)}y` : w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w)

/**
 * What two titles are compared on: the normalized words in order without stop words, plurals folded, and whether
 * the title is negated. @param {string} title @returns {{ words: string[], negated: boolean }}
 */
export function titleKey(title) {
  const t = String(title ?? '')
  return { words: normalize(t).split(' ').filter((w) => w && !TITLE_STOP.has(w)).map(stem), negated: NEGATION.test(t) }
}

/**
 * Near-identical titles: the same negation, and the shorter title's words appear in the longer one in the same order,
 * with no other word (titles of two words) or one more word at most ("Migrations need a down step" and "Every
 * migration needs a down step"). A swapped word ("Use pnpm for builds" / "Use npm for builds") or order ("Prefer tabs
 * over spaces" / "Prefer spaces over tabs") is a different title. A one-word title matches nothing.
 * @param {{ words: string[], negated: boolean }} a @param {{ words: string[], negated: boolean }} b
 */
export function closeTitleKeys(a, b) {
  const [x, y] = a.words.length <= b.words.length ? [a.words, b.words] : [b.words, a.words]
  if (x.length < 2 || a.negated !== b.negated || y.length - x.length > (x.length >= 3 ? 1 : 0)) return false
  let i = 0
  for (const w of y) if (i < x.length && w === x[i]) i++
  return i === x.length
}

/** @param {string} a @param {string} b */
export const sameTitle = (a, b) => closeTitleKeys(titleKey(a), titleKey(b))

/**
 * Two learnings are the same rule when they have the same fingerprint, a word-set similarity of at least SIMILAR on
 * title + body, or near-identical titles (`sameTitle`), whatever their bodies say.
 * @param {{ title?: unknown, body?: unknown }} a @param {{ title?: unknown, body?: unknown }} b
 */
export function sameLearning(a, b) {
  const [ta, ba, tb, bb] = [a.title, a.body, b.title, b.body].map((s) => String(s ?? ''))
  return fingerprint(ta, ba) === fingerprint(tb, bb) || similarity(`${ta} ${ba}`, `${tb} ${bb}`) >= SIMILAR || sameTitle(ta, tb)
}

/** kebab-case slug of at most `max` chars, cut at a word boundary (a single longer word is cut). @param {string} s */
export function slugify(s, max = 60) {
  let slug = String(s ?? '')
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  if (slug.length > max) {
    const end = slug.lastIndexOf('-', max) // a '-' at index max means the first max chars end on a whole word
    slug = slug.slice(0, end > 0 ? end : max)
  }
  return slug.replace(/-+$/, '') || 'item'
}

export const today = () => new Date().toISOString().slice(0, 10)
export const nowIso = () => new Date().toISOString()

/** @param {string} file @param {any} fallback */
export function readJson(file, fallback = null) {
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return fallback }
}

/** True when `child` is `parent` or inside it (both absolute). @param {string} parent @param {string} child */
export function within(parent, child) {
  const r = relative(parent, child)
  return r === '' || (r !== '..' && !r.startsWith(`..${sep}`) && !isAbsolute(r))
}

/**
 * The real path a write to `file` lands on, checked against the repository `root`: every existing component below
 * `root` that is a symlink is followed, and the result must stay inside realpath(root). Missing components are fine
 * (they get created inside). A symlink to another file in the repo (CLAUDE.md -> AGENTS.md) resolves to that file, so
 * a write through it keeps the link. Throws when the path, or a symlink on it, leaves the repository.
 * @param {string} root @param {string} file @returns {string}
 */
export function resolveInside(root, file) {
  const abs = resolve(root, file)
  if (!within(resolve(root), abs)) throw new Error(`refusing to write outside the repository: ${file}`)
  const realRoot = realpathSync(root)
  const shown = relative(resolve(root), abs)
  /** @type {string[]} components still to walk, relative to `cur` */
  let todo = shown ? shown.split(sep) : []
  let cur = realRoot
  for (let hops = 0; todo.length;) {
    const next = join(cur, /** @type {string} */ (todo.shift()))
    let st
    try { st = lstatSync(next) } catch { return join(next, ...todo) } // missing: the rest is created inside
    if (!st.isSymbolicLink()) { cur = next; continue }
    if (++hops > 40) throw new Error(`too many symlinks: ${shown}`)
    let target
    try { target = realpathSync(next) } catch { target = resolve(dirname(next), readlinkSync(next)) } // a dangling link
    if (!within(realRoot, target)) throw new Error(`refusing to write through a symlink that leaves the repository: ${shown}`)
    // Walk on from the link's target; a dangling target is re-checked component by component.
    todo = [...relative(realRoot, target).split(sep).filter(Boolean), ...todo]
    cur = realRoot
  }
  return cur
}

/**
 * Atomic write (temp + rename). With `root` (a repository), the path goes through `resolveInside` first: a symlinked
 * file or directory inside the repo is written at its target and the link stays; one that leaves the repo is refused.
 * Without `root` the path is used as given (agentlore's private state under $AGENTLORE_HOME).
 * @param {string} file @param {string} text @param {number} [mode] @param {string} [root]
 */
export function writeFileAtomic(file, text, mode, root) {
  const target = root ? resolveInside(root, file) : file
  mkdirSync(dirname(target), { recursive: true })
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, text, mode ? { mode } : undefined)
  renameSync(tmp, target)
  if (mode) { try { chmodSync(target, mode) } catch {} }
}

/**
 * Writes `text` to `<root>/<rel>` without following a symlink out of the repository (see `resolveInside`): the helper
 * for every file agentlore writes into a user's repo (compile targets, init, uninstall, rules and decisions).
 * @param {string} root @param {string} rel @param {string} text @param {number} [mode]
 */
export const safeWrite = (root, rel, text, mode) => writeFileAtomic(join(root, rel), text, mode, root)

/** True when a process with this pid exists (also one of another user). @param {unknown} pid */
export function pidAlive(pid) {
  if (!Number.isInteger(pid) || /** @type {number} */ (pid) <= 0) return false // 0 or a negative pid would signal a group
  try { process.kill(/** @type {number} */ (pid), 0); return true } catch (e) { return /** @type {any} */ (e)?.code === 'EPERM' }
}

/** @param {number} ms */
function sleepSync(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) } catch {}
}

/**
 * Writes all of `text` to `fd`, also when it is a non-blocking pipe: loops over partial writes and retries on EAGAIN
 * for up to `ms` in total. Returns false when it gave up.
 * @param {number} fd @param {string} text @param {number} [ms]
 */
export function writeFully(fd, text, ms = 5000) {
  const buf = Buffer.from(text, 'utf8')
  const end = Date.now() + ms
  let off = 0
  while (off < buf.length) {
    try {
      off += writeSync(fd, buf, off, buf.length - off)
    } catch (e) {
      const code = /** @type {any} */ (e)?.code
      if ((code !== 'EAGAIN' && code !== 'EWOULDBLOCK') || Date.now() > end) return false
      sleepSync(5)
    }
  }
  return true
}

/** @param {string} file @param {any} data @param {number} [mode] */
export const writeJson = (file, data, mode) => writeFileAtomic(file, JSON.stringify(data, null, 2) + '\n', mode)

/** Private directory (700). @param {string} dir */
export function ensurePrivateDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  try { chmodSync(dir, 0o700) } catch {}
  return dir
}

/**
 * Runs a command without a shell. Never throws.
 * @param {string} cmd @param {string[]} args @param {{ cwd?: string, input?: string, timeout?: number, env?: Record<string,string> }} [opts]
 * @returns {{ code: number, stdout: string, stderr: string }}
 */
export function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, {
    cwd: opts.cwd, input: opts.input, timeout: opts.timeout ?? 60_000, encoding: 'utf8',
    env: opts.env ? { ...process.env, ...opts.env } : process.env, maxBuffer: 32 * 1024 * 1024,
  })
  return { code: r.status ?? (r.error ? 127 : 1), stdout: r.stdout ?? '', stderr: r.stderr ?? (r.error ? String(r.error.message) : '') }
}

/** @param {string} bin */
export function which(bin) {
  const r = run(process.platform === 'win32' ? 'where' : 'which', [bin], { timeout: 5000 })
  return r.code === 0 ? r.stdout.split('\n')[0].trim() : ''
}

export { existsSync }
