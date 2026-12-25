/**
 * Per-install daemon access token.
 *
 * The daemon requires `Authorization: Bearer <token>` on every HTTP route
 * except GET /health. On first start it mints a random token into
 * `<settings dir>/daemon-token` (0600, next to adf-settings.json and
 * runtime-enc-key); local clients (adf CLI, terminal app, daemon control)
 * read the same file, so nothing needs configuring on this machine. A web
 * page cannot read the file, which is what stops cross-site requests.
 * ADF_DAEMON_TOKEN overrides the file on both sides.
 *
 * Unlike runtime-enc-key, the token guards nothing at rest: an unreadable or
 * malformed file is simply replaced (clients re-read it on a 401).
 */

import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { defaultUserDataPath } from '../utils/user-data-path'
import { protectSecretFile } from '../utils/secret-file'

export const DAEMON_TOKEN_FILENAME = 'daemon-token'
const MIN_TOKEN_LENGTH = 32

export function daemonTokenPath(settingsDir: string): string {
  return join(settingsDir, DAEMON_TOKEN_FILENAME)
}

/** The settings directory the daemon uses (same resolution as daemon/index.ts). */
export function daemonSettingsDir(env: NodeJS.ProcessEnv = process.env): string {
  const settingsFile = env.ADF_DAEMON_SETTINGS ?? join(defaultUserDataPath({ quiet: true }), 'adf-settings.json')
  return dirname(settingsFile)
}

function validToken(raw: string): string | null {
  const token = raw.trim()
  return token.length >= MIN_TOKEN_LENGTH && /^[A-Za-z0-9_-]+$/.test(token) ? token : null
}

/** The token in `<settingsDir>/daemon-token`, or null (absent, unreadable, malformed). */
export function readDaemonToken(settingsDir: string): string | null {
  try {
    return validToken(readFileSync(daemonTokenPath(settingsDir), 'utf-8'))
  } catch {
    return null
  }
}

/**
 * Write the token through a temp file that is restricted to the current user
 * before the token goes in (an NTFS ACL and mode bits stay with the file). A
 * failed restriction is logged and the token still written: the daemon must
 * start where the file system has no ACLs. Without `replace`, throws EEXIST
 * when the file is there.
 */
function writeToken(path: string, token: string, replace: boolean): void {
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  try {
    writeFileSync(tmp, '', { mode: 0o600, flag: 'wx' })
    protectSecretFile(tmp)
    writeFileSync(tmp, `${token}\n`)
    if (!replace) {
      try {
        linkSync(tmp, path) // never over an existing file, and whole from the first read
        return
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'EEXIST' || existsSync(path)) throw Object.assign(new Error(`${path} exists`), { code: 'EEXIST' })
        // No hard links here (FAT, some network shares).
      }
    }
    renameSync(tmp, path)
  } finally {
    try { unlinkSync(tmp) } catch { /* renamed, or never created */ }
  }
}

/** Read the token, minting it (0600) on first use. */
export function ensureDaemonToken(settingsDir: string): { token: string; path: string; created: boolean } {
  const path = daemonTokenPath(settingsDir)
  const existing = readDaemonToken(settingsDir)
  if (existing) {
    // A file from before W5-D1 (or copied in) gets the same protection at every boot.
    protectSecretFile(path)
    return { token: existing, path, created: false }
  }
  mkdirSync(settingsDir, { recursive: true })
  const token = randomBytes(32).toString('base64url')
  if (!existsSync(path)) {
    try {
      // Two daemons sharing these settings may start at once; the loser
      // reads the winner's token instead of overwriting it.
      writeToken(path, token, false)
      return { token, path, created: true }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') throw err
      const raced = readDaemonToken(settingsDir)
      if (raced) return { token: raced, path, created: false }
    }
  }
  // Present but malformed: replace it.
  writeToken(path, token, true)
  return { token, path, created: true }
}

/** Constant-time comparison (hashing first equalizes lengths). */
export function tokensEqual(presented: string, expected: string): boolean {
  const a = createHash('sha256').update(presented, 'utf-8').digest()
  const b = createHash('sha256').update(expected, 'utf-8').digest()
  return timingSafeEqual(a, b)
}
