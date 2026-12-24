import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { MessageBoxOptions } from 'electron'
import {
  choiceDialog,
  keyringGuidance,
  plaintextConfirmDialog,
  settleSecretStorageAtLaunch,
  type SecretStorageLaunchDeps,
} from '../../../src/main/services/secret-storage-launch'
import { SECRET_STORAGE_POLICY_KEY, type SecretCipher } from '../../../src/main/services/secret-storage-policy'

const PHRASE = 'legal winner thank year wave sausage worth useful legal winner thank yellow'

const cipher: SecretCipher = {
  encrypt: (plain) => 'safe:' + Buffer.from(plain).toString('base64'),
  decrypt: (stored) => (stored.startsWith('safe:') ? Buffer.from(stored.slice(5), 'base64').toString() : null),
}

let dir: string
let path: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'adf-secret-launch-'))
  path = join(dir, 'adf-settings.json')
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

/** Answers the dialogs by button label, in order; records what was asked. */
function harness(answers: Array<{ button: string; checkbox?: boolean } | ((o: MessageBoxOptions) => { button: string; checkbox?: boolean })>, opts: Partial<SecretStorageLaunchDeps> & { keyring?: () => boolean } = {}) {
  const asked: MessageBoxOptions[] = []
  const log: string[] = []
  const deps: SecretStorageLaunchDeps = {
    settingsPath: path,
    platform: 'linux',
    keyring: () => false,
    cipher,
    log: (line) => log.push(line),
    ask: async (options) => {
      asked.push(options)
      const next = answers.shift()
      if (!next) throw new Error(`unexpected dialog: ${options.message}`)
      const { button, checkbox } = typeof next === 'function' ? next(options) : next
      const response = options.buttons!.indexOf(button)
      if (response < 0) throw new Error(`no "${button}" in [${options.buttons!.join(', ')}]`)
      return { response, checkboxChecked: checkbox ?? false }
    },
    ...opts,
  }
  return { deps, asked, log }
}

const disk = () => JSON.parse(readFileSync(path, 'utf-8')) as Record<string, unknown>

describe('nothing stored unencrypted', () => {
  it.each([
    ['a fresh install', null],
    ['only ciphertext', { ownerMnemonic: 'safe:Y2lwaGVy' }],
    ['the keychain chosen before', { [SECRET_STORAGE_POLICY_KEY]: 'keyring', ownerMnemonic: 'safe:Y2lwaGVy' }],
  ])('%s without a keychain: asks nothing and writes nothing (the daemon stores the secrets)', async (_name, settings) => {
    if (settings) writeFileSync(path, JSON.stringify(settings))
    const { deps, asked } = harness([])
    expect(await settleSecretStorageAtLaunch(deps)).toBe('continue')
    expect(asked).toEqual([])
    if (settings) expect(disk()).toEqual(settings)
    else expect(existsSync(path)).toBe(false)
  })
})

describe('an existing unencrypted install (no choice saved)', () => {
  const legacy = { ownerDid: 'did:key:zOwner', ownerMnemonic: PHRASE, runtimePrivateKey: 'cnVudGltZQ==', theme: 'dark' }

  it('without a keychain: Store Unencrypted needs the warning acknowledged; Back returns to the question; nothing is saved until then', async () => {
    writeFileSync(path, JSON.stringify(legacy))
    const { deps, asked } = harness([
      { button: 'Keep Unencrypted…' },
      { button: 'Store Unencrypted', checkbox: false }, // not acknowledged: asked again
      { button: 'Back' },
      () => { expect(disk()).toEqual(legacy); return { button: 'Keep Unencrypted…' } },
      { button: 'Store Unencrypted', checkbox: true },
    ])
    expect(await settleSecretStorageAtLaunch(deps)).toBe('continue')
    expect(asked.map((o) => o.title)).toEqual(['Secret storage', 'Store secrets unencrypted', 'Store secrets unencrypted', 'Secret storage', 'Store secrets unencrypted'])
    expect(asked[1].checkboxLabel).toBe('I understand these secrets will not be encrypted')
    expect(asked[1].checkboxChecked).toBe(false)
    expect(asked[1].defaultId).toBe(1) // Back is the default
    expect(disk()).toEqual({ ...legacy, [SECRET_STORAGE_POLICY_KEY]: 'plaintext' })
    // Remembered: the next launch asks nothing, even once a keychain works (switching back is the user's move in Settings).
    const next = harness([], { keyring: () => true })
    expect(await settleSecretStorageAtLaunch(next.deps)).toBe('continue')
    expect(next.asked).toEqual([])
  })

  it('Retry rechecks the keychain; once it works the question offers to encrypt', async () => {
    writeFileSync(path, JSON.stringify(legacy))
    let keyring = false
    const { deps, asked } = harness([
      { button: 'Retry' },
      () => { keyring = true; return { button: 'Retry' } },
      { button: 'Encrypt with Keychain' },
    ], { keyring: () => keyring })
    expect(await settleSecretStorageAtLaunch(deps)).toBe('continue')
    expect(asked).toHaveLength(3)
    expect(asked[0].cancelId).toBe(2) // Esc / closing the dialog is Quit
    expect(cipher.decrypt(disk().ownerMnemonic as string)).toBe(PHRASE)
  })

  it('is asked even with a working keychain, and nothing changes before the answer', async () => {
    writeFileSync(path, JSON.stringify(legacy))
    const bytes = readFileSync(path, 'utf-8')
    const { deps, asked } = harness([{ button: 'Quit' }], { keyring: () => true })
    expect(await settleSecretStorageAtLaunch(deps)).toBe('quit')
    expect(asked[0].message).toBe('2 ADF Studio secrets are stored unencrypted')
    expect(asked[0].buttons).toEqual(['Encrypt with Keychain', 'Keep Unencrypted…', 'Quit'])
    expect(readFileSync(path, 'utf-8')).toBe(bytes)
  })

  it('Encrypt with Keychain migrates every secret, keeps the identity, and asks nothing more', async () => {
    writeFileSync(path, JSON.stringify(legacy))
    const { deps, log } = harness([{ button: 'Encrypt with Keychain' }], { keyring: () => true })
    expect(await settleSecretStorageAtLaunch(deps)).toBe('continue')
    const after = disk()
    expect(after[SECRET_STORAGE_POLICY_KEY]).toBe('keyring')
    expect(cipher.decrypt(after.ownerMnemonic as string)).toBe(PHRASE)
    expect(cipher.decrypt(after.runtimePrivateKey as string)).toBe('cnVudGltZQ==')
    expect(after.ownerDid).toBe('did:key:zOwner')
    expect(after.theme).toBe('dark')
    expect(log.join('\n')).not.toContain('legal winner')
  })

  it('a failed migration is shown, leaves the file as it was, and asks again', async () => {
    writeFileSync(path, JSON.stringify(legacy))
    const bytes = readFileSync(path, 'utf-8')
    const { deps, asked } = harness([{ button: 'Encrypt with Keychain' }, { button: 'OK' }, { button: 'Quit' }], {
      keyring: () => true,
      cipher: { ...cipher, decrypt: () => null },
    })
    expect(await settleSecretStorageAtLaunch(deps)).toBe('quit')
    expect(asked[1]).toMatchObject({ type: 'error', message: 'The secrets could not be encrypted' })
    expect(asked[1].detail).toMatch(/Nothing was changed\.$/)
    expect(readFileSync(path, 'utf-8')).toBe(bytes)
  })

  it('Keep Unencrypted saves the choice and leaves the values as they are', async () => {
    writeFileSync(path, JSON.stringify(legacy))
    const { deps } = harness([{ button: 'Keep Unencrypted…' }, { button: 'Store Unencrypted', checkbox: true }], { keyring: () => true })
    expect(await settleSecretStorageAtLaunch(deps)).toBe('continue')
    expect(disk()).toEqual({ ...legacy, [SECRET_STORAGE_POLICY_KEY]: 'plaintext' })
  })

})

describe('the keychain was chosen before and is gone now, with a secret left unencrypted', () => {
  it('offers Continue Without Keychain: nothing is written', async () => {
    writeFileSync(path, JSON.stringify({ [SECRET_STORAGE_POLICY_KEY]: 'keyring', ownerMnemonic: 'safe:Y2lwaGVy', runtimePrivateKey: 'cnVudGltZQ==' }))
    const bytes = readFileSync(path, 'utf-8')
    const { deps, asked } = harness([{ button: 'Continue Without Keychain' }])
    expect(await settleSecretStorageAtLaunch(deps)).toBe('continue')
    expect(asked[0].buttons).toEqual(['Retry', 'Continue Without Keychain', 'Keep Unencrypted…', 'Quit'])
    expect(readFileSync(path, 'utf-8')).toBe(bytes)
  })
})

describe('dialog text', () => {
  it('gives short per-platform steps without promising a package fixes everything', () => {
    expect(keyringGuidance('linux')).toMatch(/gnome-keyring/)
    expect(keyringGuidance('linux')).toMatch(/KWallet.*Frameworks 5\.97.*depends on your distribution/)
    expect(keyringGuidance('linux')).toMatch(/Installing a package is not always enough/)
    expect(keyringGuidance('darwin')).toMatch(/login keychain.*Allow/)
    expect(keyringGuidance('win32')).toMatch(/DPAPI/)
    for (const platform of ['linux', 'darwin', 'win32'] as const) {
      const { options } = choiceDialog({ keyringAvailable: false, plaintextSecrets: 1, keyringChosenBefore: false }, platform)
      expect(options.detail).toContain(keyringGuidance(platform))
    }
  })

  it('the warning names the file and what plain text means', () => {
    const options = plaintextConfirmDialog('/home/u/.config/ADF Studio/adf-settings.json')
    expect(options.detail).toContain('/home/u/.config/ADF Studio/adf-settings.json')
    expect(options.detail).toMatch(/can copy these secrets and act as you/)
    expect(options.type).toBe('warning')
  })
})
