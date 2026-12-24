import { useEffect, useState } from 'react'
import { useAppStore } from '../../stores/app.store'

/**
 * Strip below the title bar when the daemon on this machine cannot use its
 * owner: it does not have the seed phrase, or it has no keychain and its
 * passphrase file is locked (as after each daemon start). Studio never mints a
 * replacement owner; this says so and opens Settings → Identity. It is
 * This computer's (window.adfApi): a remote's owner is restored on its
 * machine, and its Settings → Identity page says so (settings-scopes.md §7).
 */
export function IdentityRestoreBanner() {
  const openSettingsAt = useAppStore((s) => s.openSettingsAt)
  const [owner, setOwner] = useState<{ did: string; locked: boolean } | null>(null)

  useEffect(() => {
    const check = () => {
      window.adfApi?.getOwnerIdentityStatus?.()
        .then((status) => setOwner(status?.restoreRequired || status?.passphraseLocked ? { did: status.ownerDid, locked: !!status.passphraseLocked } : null))
        .catch(() => setOwner(null))
    }
    check()
    // Restored in Settings, or in the terminal on this machine: re-check on return.
    window.addEventListener('focus', check)
    return () => window.removeEventListener('focus', check)
  }, [])

  if (!owner) return null
  return <OwnerIdentityStrip ownerDid={owner.did} locked={owner.locked} onOpen={() => openSettingsAt('identity', 'restore-identity')} />
}

export function OwnerIdentityStrip({ ownerDid, locked, onOpen }: { ownerDid: string; locked: boolean; onOpen: () => void }) {
  const short = ownerDid.length > 24 ? `${ownerDid.slice(0, 14)}…${ownerDid.slice(-4)}` : ownerDid
  return (
    <div role="status" className="w-full shrink-0">
      <button
        type="button"
        onClick={onOpen}
        className="w-full flex items-center justify-center gap-2 px-3 py-1.5 border-b border-[var(--adf-ui-warning)]/30 bg-[var(--adf-ui-warning-subtle)] text-[11px] text-[var(--adf-ui-warning)] cursor-pointer focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--adf-ui-accent)]"
      >
        <span>
          {locked
            ? <>Owner identity <span className="font-mono">{short}</span> is locked: the server needs its passphrase after each start.</>
            : <>The server does not have the seed phrase of owner identity <span className="font-mono">{short}</span>. Enter its 12 words to use it.</>}
        </span>
        <span className="font-medium underline">{locked ? 'Unlock' : 'Restore identity'}</span>
      </button>
    </div>
  )
}
