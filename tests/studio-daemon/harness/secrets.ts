import { existsSync } from 'node:fs'
import Database from 'better-sqlite3'
import { envelopeFromAlgo, openKeySlot, openWithDek, type EnvelopeName, type EnvelopeSlot } from '../../../src/main/crypto/envelope-crypto'
import { APP_API_KEY, LEGACY_SECRET, SEALED_KEY, type FixtureSpec } from './fixtures'
import identityFixture from './identity.fixture.json'
import type { StepRecord } from './run-record'

/**
 * The secrets of a run, for the check that none of them reaches a Studio that
 * must not have it (checks.ts).
 */
export interface RunSecrets {
  /** Private keys: the owner's machine keys and every agent's. Shown in no mode. */
  keys: string[]
  /** Seed phrase, provider keys, tokens, passwords. A remote daemon never sends them back. */
  values: string[]
}

/** A value of the identity fixture (its `safe:` encoding, electron-fake.ts). */
const unsafe = (value: string) => Buffer.from(value.replace(/^safe:/, ''), 'base64').toString('utf-8').slice('fake-safe:'.length)

/** The fixture owner's seed phrase. */
export const OWNER_PHRASE = unsafe(identityFixture.ownerMnemonic)
const RUNTIME_ENC_KEY = unsafe(identityFixture.runtimeEncPrivateKey)

/** What the fixtures store, some of it readable only with a password. */
export function fixtureSecrets(specs: readonly FixtureSpec[]): RunSecrets {
  return {
    keys: [unsafe(identityFixture.runtimePrivateKey), RUNTIME_ENC_KEY],
    values: [OWNER_PHRASE, APP_API_KEY, ...specs.flatMap((s) => [
      ...(s.legacyPassword ? [s.legacyPassword, LEGACY_SECRET] : []),
      ...(s.lockedCredentials ? [s.lockedCredentials.sharePassword, SEALED_KEY] : []),
      ...(s.ownerSealedKey ? [s.ownerSealedKey] : []),
    ])],
  }
}

/** Every value in the agents' keystores as they are now, sealed ones opened with this machine's key. Public keys and envelope slots are no secrets. */
export function storedSecrets(files: readonly string[]): RunSecrets {
  const out: RunSecrets = { keys: [], values: [] }
  for (const file of files) {
    if (!existsSync(file)) continue
    const db = new Database(file, { readonly: true, fileMustExist: true })
    try {
      // A file of an older schema has no keystore yet.
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'adf_identity'").get()) continue
      const rows = db.prepare('SELECT purpose, value, encryption_algo AS algo FROM adf_identity').all() as Array<{ purpose: string; value: Buffer; algo: string }>
      const dek = (envelope: EnvelopeName): Buffer | null => {
        const descriptor = rows.find((r) => r.purpose === `crypto:envelope:${envelope}`)
        const slots = descriptor ? (JSON.parse(descriptor.value.toString('utf-8')) as { slots: EnvelopeSlot[] }).slots : []
        for (const slot of slots) {
          const opened = slot.type === 'runtime' ? openKeySlot(slot, envelope, Buffer.from(RUNTIME_ENC_KEY, 'base64')) : null
          if (opened) return opened
        }
        return null
      }
      for (const { purpose, value, algo } of rows) {
        if (purpose.startsWith('crypto:') && !purpose.includes('private')) continue
        const envelope = envelopeFromAlgo(algo)
        const key = envelope && dek(envelope)
        const text = algo === 'plain' ? value.toString('utf-8') : key ? openWithDek(value, key)?.toString('utf-8') : null
        if (text) (purpose.startsWith('crypto:') ? out.keys : out.values).push(...secretsIn(text))
      }
    } finally {
      db.close()
    }
  }
  return out
}

/** The value itself, or the secret fields of a JSON one (an OAuth session). */
function secretsIn(text: string): string[] {
  try {
    const parsed: unknown = JSON.parse(text)
    if (parsed && typeof parsed === 'object') return [text, ...fields(parsed, /token$|secret|verifier/i)]
  } catch { /* a plain value */ }
  return [text]
}

function fields(value: unknown, name: RegExp): string[] {
  if (!value || typeof value !== 'object') return []
  return Object.entries(value).flatMap(([key, v]) => (typeof v === 'string' ? (name.test(key) ? [v] : []) : fields(v, name)))
}

/** What the scenario typed into Studio's credential, password and key fields. */
function typedSecrets(steps: readonly StepRecord[]): string[] {
  return steps.flatMap((s) => (s.kind === 'invoke' && /credential|identity|settings/.test(s.channel) ? fields(s.args, /^(value|password|apiKey)$/) : []))
    .filter((v) => v && v !== '__redacted__')
}

/** A secret as text and in the other forms it could travel in: base64 of it, and a base64 key's own bytes. */
function forms(secret: string): string[] {
  const seed = Buffer.from(secret, 'base64').subarray(-32)
  const key = seed.length === 32 && Buffer.from(secret, 'base64').toString('base64') === secret ? [seed.toString('base64').replace(/=+$/, ''), seed.toString('hex')] : []
  return [secret, JSON.stringify(secret).slice(1, -1), Buffer.from(secret).toString('base64').replace(/=+$/, ''), ...key]
}

/** Which secrets `received` shows that Studio must not have, as a short description each. */
export function shownSecrets(received: string, secrets: RunSecrets, steps: readonly StepRecord[], remote: boolean): string[] {
  const hidden = [...secrets.keys, ...(remote ? [...secrets.values, ...typedSecrets(steps)] : [])]
  return [...new Set(hidden)].filter((s) => forms(s).some((form) => received.includes(form))).map((s) => `${s.slice(0, 12)}… (${s.length} characters)`)
}
