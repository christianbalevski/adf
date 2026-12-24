import React from 'react'
import { Button, SettingsGroup, SettingsRow, TextInput } from '../ui'
import { changeOn } from './RemoteAccessSettings'

/** The parts of the owner identity status that say it cannot be used here yet. */
export interface OwnerIdentityNeed {
  ownerDid: string
  hasMnemonic: boolean
  restoreRequired?: boolean
  /** The daemon keeps the phrase in its passphrase file, and nobody unlocked it since the daemon started. */
  passphraseLocked?: boolean
}

/** The import answers after which the dialog asks for the passphrase of the daemon's file (no keychain there). */
export const importAsksPassphrase = (code: string | undefined): boolean =>
  code === 'passphrase_required' || code === 'weak_passphrase' || code === 'wrong_passphrase'

/**
 * Settings → Identity, while the daemon cannot use the owner on record: it
 * does not have the seed phrase (restore it, never mint a replacement), or it
 * has no keychain and its passphrase file is locked, as after each start.
 */
export function OwnerIdentityNeedGroup({ status, remote, runtimeName, onEnterWords }: {
  status: OwnerIdentityNeed
  remote: boolean
  runtimeName: string
  onEnterWords: () => void
}) {
  const locked = !!status.passphraseLocked
  if (!locked && !status.restoreRequired) return null
  return (
    <div data-settings-anchor="restore-identity">
      <SettingsGroup
        title={locked ? 'Owner identity locked' : 'Restore identity'}
        description={locked
          ? 'The server has no keychain, so it keeps this owner in a passphrase-protected file that locks each time the server stops. Until it is unlocked, agents that were never opened here keep their credentials locked. Run adf identity unlock in a terminal, or enter the 12 words and the passphrase here.'
          : "Enter this owner's 12 words to use it here; Studio never creates a new owner or restamps your agents for this."}
        hint={locked ? undefined : status.hasMnemonic
          ? "The ADF daemon on this computer cannot read this owner's seed phrase. Studio still holds a copy: Back up seed phrase below shows it."
          : "The ADF daemon does not have this owner's seed phrase, and Studio cannot read it either."}
      >
        <SettingsRow label="Owner" description={<span className="font-mono break-all">{status.ownerDid}</span>}>
          {remote
            ? <span className="text-[12px] text-[var(--adf-ui-text-muted)]">{changeOn(runtimeName)}</span>
            : <Button variant="primary" onClick={onEnterWords}>{locked ? 'Unlock' : 'Restore identity'}</Button>}
        </SettingsRow>
      </SettingsGroup>
    </div>
  )
}

/** The passphrase of the daemon's owner file: chosen now, or (`existing`) the one it was made with. */
export function ImportPassphraseField({ value, onChange, existing }: { value: string; onChange: (value: string) => void; existing: boolean }) {
  return (
    <div className="mb-2">
      <TextInput
        aria-label="Passphrase"
        type="password"
        autoComplete="off"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={existing ? 'Passphrase' : 'New passphrase, at least 8 characters'}
        className="!w-full text-sm"
      />
      <p className="mt-1 text-xs text-[var(--adf-ui-text-muted)]">
        {existing
          ? 'The passphrase this owner is protected with on this computer.'
          : 'This computer has no keychain, so the server keeps the seed phrase in a file protected by this passphrase. Keep it: the server needs it again each time it starts.'}
      </p>
    </div>
  )
}
