import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync, mkdirSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

const h = vi.hoisted(() => ({ userDataDir: '' }))

vi.mock('electron', () => ({
  app: { getPath: () => h.userDataDir, on: () => {}, getName: () => 't', getVersion: () => '0' },
  // A usable (fake) keychain: Studio stores no secret without one unless the user chose plain text.
  safeStorage: { isEncryptionAvailable: () => true, encryptString: (s: string) => Buffer.from(s), decryptString: (b: Buffer) => b.toString() },
  shell: { openExternal: async () => {} },
  ipcMain: { handle: () => {}, on: () => {}, removeHandler: () => {}, removeAllListeners: () => {} },
  BrowserWindow: class {},
  dialog: {}
}))

import { LegacyStudioSettings, wrapToTrustedDaemons } from '../../helpers/legacy-studio-settings'
import { AdfWorkspace } from '../../../src/main/adf/adf-workspace'
import { ensureDaemonEncKey } from '../../../src/main/daemon/daemon-enc-key'
import { materializeCredentialFiles } from '../../../src/main/services/mcp-credential-files'
import { setWorkspaceIdentityHooks, unlockWorkspaceEnvelopes } from '../../../src/main/runtime/identity-provisioner'

let rootDir: string
let agentsDir: string
let daemonDir: string

function makeSettings(): LegacyStudioSettings {
  const settings = new LegacyStudioSettings()
  settings.getOwnerIdentity().ensureIdentity()
  return settings
}

beforeEach(() => {
  rootDir = mkdtempSync(join(tmpdir(), 'adf-daemon-slot-'))
  h.userDataDir = join(rootDir, 'userData')
  agentsDir = join(rootDir, 'agents')
  daemonDir = join(rootDir, 'daemon')
  mkdirSync(h.userDataDir, { recursive: true })
  mkdirSync(agentsDir, { recursive: true })
  mkdirSync(daemonDir, { recursive: true })
})

afterEach(() => {
  rmSync(rootDir, { recursive: true, force: true })
})

describe('trusted daemon envelope slots an older Studio added (mcp-credential-identity Phase C)', () => {
  it('lets the daemon key unlock credentials (round-trip) while identity stays foreign to it', () => {
    const daemonKey = ensureDaemonEncKey(daemonDir)
    const settings = makeSettings()
    settings.set('trustedDaemonEncKeys', [daemonKey.publicKeyB64])
    const svc = settings.getOwnerIdentity()

    const path = join(agentsDir, 'b.adf')
    const ws = AdfWorkspace.create(path, { name: 'b' })
    try {
      svc.ensureWorkspaceIdentity(ws)
      wrapToTrustedDaemons(settings, ws)
      ws.setIdentitySealed('mcp:@x/drive:file:~/.config/x/tokens.json', JSON.stringify({ encoding: 'base64', data: Buffer.from('tok').toString('base64'), mode: 384 }))
    } finally {
      ws.close()
    }

    // Reopen cold, as the daemon would — only the daemon's file-based key.
    const reopened = AdfWorkspace.open(path)
    try {
      expect(reopened.getIdentityDecrypted('mcp:@x/drive:file:~/.config/x/tokens.json', null)).toBeNull()
      const states = reopened.unlockEnvelopes({ runtimeEncPrivateKey: daemonKey.privateKeyPkcs8 })
      expect(states.credentials).toBe('unlocked')
      expect(states.identity).not.toBe('unlocked')
      const raw = reopened.getIdentityDecrypted('mcp:@x/drive:file:~/.config/x/tokens.json', null)
      expect(raw).not.toBeNull()
      expect(JSON.parse(raw as string).data).toBe(Buffer.from('tok').toString('base64'))
    } finally {
      reopened.close()
    }
  })

  it('an un-provisioned daemon fails required-file materialization with the locked hint', async () => {
    // No trusted key registered — Studio seals a row, daemon has no slot.
    const settings = makeSettings()
    const svc = settings.getOwnerIdentity()
    const path = join(agentsDir, 'd.adf')
    const ws = AdfWorkspace.create(path, { name: 'd' })
    try {
      svc.ensureWorkspaceIdentity(ws)
      ws.setIdentitySealed('mcp:drive:file:~/.config/x/keys.json', JSON.stringify({ encoding: 'base64', data: 'QQ==', mode: 384 }))
    } finally {
      ws.close()
    }

    const daemonView = AdfWorkspace.open(path) // no unlock — daemon without a slot
    try {
      const hint = 'Make the owner identity available and open the agent once.'
      await expect(materializeCredentialFiles(
        {
          getDecrypted: (p) => daemonView.getIdentityDecrypted(p, null),
          hasRow: (p) => daemonView.getIdentityRow(p) !== null,
          envelopeLockedHint: hint,
        },
        { name: 'drive', transport: 'stdio', npm_package: '@x/drive', credential_files: [{ path: '~/.config/x/keys.json', required: true }] },
        { kind: 'container', containerName: 'adf-mcp', home: '/workspace/x/home', copyToContainer: async () => {}, copyFromContainer: async () => {}, fileExists: async () => false },
      )).rejects.toThrow(/locked in this runtime.*Make the owner identity available and open the agent once/s)
    } finally {
      daemonView.close()
    }
  })

  it('unlocks through the daemon hook WIRING (setWorkspaceIdentityHooks), not just the direct envelope API', () => {
    const daemonKey = ensureDaemonEncKey(daemonDir)
    const settings = makeSettings()
    settings.set('trustedDaemonEncKeys', [daemonKey.publicKeyB64])
    const svc = settings.getOwnerIdentity()

    const path = join(agentsDir, 'g.adf')
    const ws = AdfWorkspace.create(path, { name: 'g' })
    try {
      svc.ensureWorkspaceIdentity(ws)
      wrapToTrustedDaemons(settings, ws)
      ws.setIdentitySealed('mcp:@x/drive:hook', 'via-hooks')
    } finally {
      ws.close()
    }

    // Register hooks exactly as daemon/index.ts does, then drive the same
    // module-level entry point the runtime uses.
    setWorkspaceIdentityHooks({
      ensureIdentity: (w) => { w.unlockEnvelopes({ runtimeEncPrivateKey: daemonKey.privateKeyPkcs8 }) },
      unlockEnvelopes: (w) => { w.unlockEnvelopes({ runtimeEncPrivateKey: daemonKey.privateKeyPkcs8 }) },
    })
    try {
      const reopened = AdfWorkspace.open(path)
      try {
        expect(reopened.getIdentityDecrypted('mcp:@x/drive:hook', null)).toBeNull()
        unlockWorkspaceEnvelopes(reopened)
        expect(reopened.getIdentityDecrypted('mcp:@x/drive:hook', null)).toBe('via-hooks')
      } finally {
        reopened.close()
      }
    } finally {
      // Reset the module-global hooks so later tests aren't affected.
      setWorkspaceIdentityHooks({ ensureIdentity: () => {}, unlockEnvelopes: () => {} })
    }
  })
})
