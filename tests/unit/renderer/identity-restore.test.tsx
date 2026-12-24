/**
 * Settings → Identity and the strip below the title bar while the daemon
 * cannot use the owner: no seed phrase there, or (no keychain) its passphrase
 * file locked, as after each daemon start.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { OwnerIdentityStrip } from '../../../src/renderer/components/common/IdentityRestoreBanner'
import { ImportPassphraseField, OwnerIdentityNeedGroup, importAsksPassphrase, type OwnerIdentityNeed } from '../../../src/renderer/components/settings/identity-restore'

;(globalThis as { React?: typeof React }).React = React

const OWNER = 'did:key:z6MkOwner'
const group = (need: Partial<OwnerIdentityNeed>, remote = false) =>
  renderToStaticMarkup(<OwnerIdentityNeedGroup status={{ ownerDid: OWNER, hasMnemonic: false, ...need }} remote={remote} runtimeName="box-1" onEnterWords={() => {}} />)

describe('the owner the daemon cannot use', () => {
  it('locked: says so, with the terminal command and Unlock', () => {
    const html = group({ passphraseLocked: true })
    expect(html).toContain('Owner identity locked')
    expect(html).toContain('locks each time the server stops')
    expect(html).toContain('adf identity unlock')
    expect(html).toMatch(/<button[^>]*>Unlock<\/button>/)
  })

  it('no seed phrase: restore; nothing at all for a usable owner; no button for a remote', () => {
    expect(group({ restoreRequired: true })).toMatch(/<button[^>]*>Restore identity<\/button>/)
    expect(group({})).toBe('')
    expect(group({ passphraseLocked: true }, true)).not.toContain('<button')
  })

  it('the strip tells the two apart', () => {
    const strip = (locked: boolean) => renderToStaticMarkup(<OwnerIdentityStrip ownerDid={OWNER} locked={locked} onOpen={() => {}} />)
    expect(strip(true)).toContain('the server needs its passphrase after each start')
    expect(strip(false)).toContain('Enter its 12 words to use it.')
    expect(strip(false)).not.toContain('set up in the terminal')
  })
})

describe('the passphrase in the import dialog', () => {
  it('is asked for after the daemon\'s passphrase refusals only', () => {
    expect(['passphrase_required', 'weak_passphrase', 'wrong_passphrase'].every(importAsksPassphrase)).toBe(true)
    expect(importAsksPassphrase('backup_unconfirmed')).toBe(false)
    expect(importAsksPassphrase(undefined)).toBe(false)
  })

  it('is a password field, and a new one says that each server start needs it', () => {
    const fresh = renderToStaticMarkup(<ImportPassphraseField value="" onChange={() => {}} existing={false} />)
    expect(fresh).toContain('type="password"')
    expect(fresh).toContain('at least 8 characters')
    expect(fresh).toContain('needs it again each time it starts')
    expect(renderToStaticMarkup(<ImportPassphraseField value="" onChange={() => {}} existing />)).not.toContain('at least 8 characters')
  })

  // IdentityTab is not rendered here (no DOM test environment): its use of the field is pinned in source.
  it('is sent with the import, and dropped on success and on close', () => {
    const source = readFileSync(join(__dirname, '../../../src/renderer/components/settings/SettingsPage.tsx'), 'utf-8').replace(/\r\n/g, '\n')
    expect(source).toContain('importOwnerMnemonic(importPhrase, expected, importPassphrase || undefined)')
    expect(source).toMatch(/if \(r\?\.success\) \{[^}]*\$\{[\s\S]*?setImportPhrase\(''\)\n\s+setImportPassphrase\(null\)\n\s+refresh\(\)/)
    expect(source).toMatch(/const closeImport = \(\) => \{\n\s+setImportOpen\(false\)\n\s+setImportPhrase\(''\)\n\s+setImportPassphrase\(null\)/)
    expect(source).toContain('open={importOpen} onClose={closeImport}')
  })
})
