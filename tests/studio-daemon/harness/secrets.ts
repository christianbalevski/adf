import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import Database from 'better-sqlite3'
import { envelopeFromAlgo, openKeySlot, openWithDek, type EnvelopeName, type EnvelopeSlot } from '../../../src/main/crypto/envelope-crypto'
import type { TestEnv } from './env'
import { APP_API_KEY, LEGACY_SECRET, SEALED_KEY, type FixtureSpec } from './fixtures'
import identityFixture from './identity.fixture.json'

/**
 * Every secret of a run by name, and the search for them in what the run
 * answered, pushed, logged and left on disk (rules.ts).
 */
export type Secrets = Map<string, Buffer>

/** A value of the identity fixture (its `safe:` encoding, electron-fake.ts). */
const unsafe = (value: string) => Buffer.from(value.replace(/^safe:/, ''), 'base64').toString('utf-8').slice('fake-safe:'.length)

/** The fixture owner's seed phrase. */
export const OWNER_PHRASE = unsafe(identityFixture.ownerMnemonic)
const RUNTIME_ENC_KEY = Buffer.from(unsafe(identityFixture.runtimeEncPrivateKey), 'base64')

export function fixtureSecrets(specs: readonly FixtureSpec[]): Secrets {
  const out: Secrets = new Map([
    ['the owner phrase', Buffer.from(OWNER_PHRASE)], ['the app provider key', Buffer.from(APP_API_KEY)],
    ['the runtime signing key', Buffer.from(unsafe(identityFixture.runtimePrivateKey), 'base64')], ['the runtime encryption key', RUNTIME_ENC_KEY],
  ])
  for (const s of specs) {
    if (s.legacyPassword) out.set(`${s.name} password`, Buffer.from(s.legacyPassword)).set(`${s.name} legacy value`, Buffer.from(LEGACY_SECRET))
    if (s.lockedCredentials) out.set(`${s.name} share password`, Buffer.from(s.lockedCredentials.sharePassword)).set(`${s.name} sealed key`, Buffer.from(SEALED_KEY))
    if (s.ownerSealedKey) out.set(`${s.name} sealed key`, Buffer.from(s.ownerSealedKey))
  }
  return out
}

/** The secret fields of a call's arguments or of a stored JSON value, at any depth. */
export function secretFields(value: unknown, names = /token$|secret|verifier|password|apiKey|mnemonic|^value$/i): Array<[string, string]> {
  if (!value || typeof value !== 'object') return []
  return Object.entries(value).flatMap(([key, v]) => (typeof v !== 'string' ? secretFields(v, names) : v && v !== '__redacted__' && names.test(key) ? [[key, v] as [string, string]] : []))
}

export interface KeystoreRow { value: Buffer | null; sealed: string; code_access: boolean }

/** An agent file as stored now: its config and its keystore, sealed values opened with this machine's key (null: another key's). */
export function readAgent(file: string, readonly = true): { config: Record<string, unknown>; keys: Record<string, KeystoreRow> } | null {
  const db = new Database(file, { readonly, fileMustExist: true })
  try {
    // A file of an older schema has no keystore yet.
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'adf_identity'").get()) return null
    const stored = db.prepare('SELECT purpose, value, encryption_algo AS algo, code_access FROM adf_identity').all() as Array<{ purpose: string; value: Buffer; algo: string; code_access: number }>
    const dek = (envelope: EnvelopeName): Buffer | null => {
      const descriptor = stored.find((r) => r.purpose === `crypto:envelope:${envelope}`)
      const slots = descriptor ? (JSON.parse(descriptor.value.toString('utf-8')) as { slots: EnvelopeSlot[] }).slots : []
      return slots.reduce<Buffer | null>((opened, slot) => opened ?? (slot.type === 'runtime' ? openKeySlot(slot, envelope, RUNTIME_ENC_KEY) : null), null)
    }
    const keys = Object.fromEntries(stored.map((r) => {
      const envelope = envelopeFromAlgo(r.algo)
      const key = envelope && dek(envelope)
      return [r.purpose, { value: r.algo === 'plain' ? Buffer.from(r.value) : key ? openWithDek(r.value, key) : null, sealed: r.algo, code_access: r.code_access === 1 }]
    }))
    const config = JSON.parse((db.prepare('SELECT config_json FROM adf_config').get() as { config_json: string }).config_json) as Record<string, unknown>
    return { config, keys }
  } finally {
    db.close()
  }
}

/** The secrets of an agent's keystore; public keys and envelope descriptors are none. */
export function keystoreSecrets(agent: string, keys: Record<string, KeystoreRow>): Secrets {
  const out: Secrets = new Map()
  for (const [purpose, { value }] of Object.entries(keys)) {
    if (!value || (purpose.startsWith('crypto:') && !purpose.includes('private'))) continue
    out.set(`${agent} ${purpose}`, value)
    try {
      for (const [field, v] of secretFields(JSON.parse(value.toString('utf-8')))) out.set(`${agent} ${purpose} ${field}`, Buffer.from(v))
    } catch { /* a plain value */ }
  }
  return out
}

/** Base64 of bytes at each of the three offsets they can have in a longer value, without the characters the neighbours change. */
const base64Of = (bytes: Buffer) => [0, 2, 3].map((skip, pad) => Buffer.concat([Buffer.alloc(pad), bytes]).toString('base64').slice(skip, Math.floor(((pad + bytes.length) * 8) / 6)))

/** Every form a secret can take in text. */
function forms(secret: Buffer): string[] {
  const text = secret.toString('utf-8')
  const isText = Buffer.from(text, 'utf-8').equals(secret)
  const decoded = Buffer.from(text, 'base64')
  // A key is also known by its raw 32 bytes, and one stored as base64 by the bytes it stands for.
  const raw = [secret, ...(isText && decoded.length >= 32 && decoded.toString('base64') === text ? [decoded] : [])].flatMap((b) => (b.length === 48 ? [b, b.subarray(16)] : [b]))
  const escaped = JSON.stringify(text).slice(1, -1)
  return [...new Set([
    ...(isText ? [text, escaped, JSON.stringify(escaped).slice(1, -1), encodeURIComponent(text)] : []),
    ...raw.flatMap((b) => [b.toString('hex'), b.toString('hex').toUpperCase(), [...b].join(','), ...base64Of(b), ...base64Of(b).map((s) => s.replace(/\+/g, '-').replace(/\//g, '_'))]),
  ])]
}

/** A value as searchable text: bytes as hex, everything else as JSON. */
const textOf = (value: unknown): string => (typeof value === 'string' ? value : JSON.stringify(value, (_key, v: unknown) => (v instanceof Uint8Array ? Buffer.from(v).toString('hex') : v)) ?? '')

/** The secrets found, as `<place>: <secret>`. */
export function findSecrets(places: ReadonlyArray<[place: string, value: unknown]>, secrets: Secrets): Array<{ place: string; name: string; value: string }> {
  const texts = places.map(([place, value]) => [place, textOf(value)] as const)
  const seen = new Set<string>()
  return [...secrets].flatMap(([name, value]) => {
    const key = value.toString('base64')
    if (value.length < 5 || seen.has(key)) return []
    seen.add(key)
    const all = forms(value)
    return texts.filter(([, text]) => all.some((form) => text.includes(form))).map(([place]) => ({ place, name, value: value.toString('utf-8') }))
  })
}

/** Where a secret is stored on purpose: the settings, the daemon's token and keychain files, the agents, the saved connections. */
const STORES = /^(adf-settings\.json|keychain\.json|daemon-local-proof.*|.*\.adf(-wal|-shm)?|cli-remote.*|.*secrets?\.json|daemon-token)$/

/** Every other file the run wrote, logs included. */
export function writtenFiles(env: TestEnv): Array<[string, string]> {
  const out: Array<[string, string]> = []
  for (const root of [env.root, ...env.directories]) {
    if (!existsSync(root)) continue
    for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || STORES.test(entry.name)) continue
      try { out.push([`file ${entry.name}`, readFileSync(join(entry.parentPath, entry.name), 'latin1')]) } catch { /* gone meanwhile */ }
    }
  }
  return out
}

/** The agent files in every agents folder of the run. */
export function agentFiles(env: TestEnv): string[] {
  return [env.agentsDir, ...env.directories.map((d) => join(d, 'agents'))].filter((d) => existsSync(d))
    .flatMap((d) => readdirSync(d).filter((f) => f.endsWith('.adf')).map((f) => join(d, f)))
}

export const agentName = (filePath: unknown) => basename(String(filePath).replace(/\\/g, '/'), '.adf')
