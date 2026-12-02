import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync, chmodSync, existsSync } from 'node:fs'
import { dirname } from 'node:path'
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

/** kebab-case slug, max 60 chars. @param {string} s */
export function slugify(s, max = 60) {
  const slug = String(s ?? '')
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  return (slug.slice(0, max).replace(/-+$/, '')) || 'item'
}

export const today = () => new Date().toISOString().slice(0, 10)
export const nowIso = () => new Date().toISOString()

/** @param {string} file @param {any} fallback */
export function readJson(file, fallback = null) {
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return fallback }
}

/** Atomic write (temp + rename). @param {string} file @param {string} text @param {number} [mode] */
export function writeFileAtomic(file, text, mode) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, text, mode ? { mode } : undefined)
  renameSync(tmp, file)
  if (mode) { try { chmodSync(file, mode) } catch {} }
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
