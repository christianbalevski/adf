import { useEffect, useRef, type ReactNode } from 'react'
import { Dialog } from './Dialog'
import { LoadBoundary, LoadFailed, onDemand } from './on-demand'
import { useAppStore } from '../../stores/app.store'
import { useDocumentStore } from '../../stores/document.store'
import { useAdfFile } from '../../hooks/useAdfFile'

const OwnerMismatchDialog = onDemand(() => import('./OwnerMismatchDialog').then((m) => m.OwnerMismatchDialog))
const AgentReviewDialog = onDemand(() => import('./AgentReviewDialog').then((m) => m.AgentReviewDialog))
const ProviderSetupDialog = onDemand(() => import('./ProviderSetupDialog').then((m) => m.ProviderSetupDialog))
const ShareAgentDialog = onDemand(() => import('./ShareAgentDialog').then((m) => m.ShareAgentDialog))

/**
 * Loads a dialog the first time it is asked for. It stays mounted after that:
 * the dialogs finish work after they close. Until it is there, and while it
 * cannot load, a modal stands in its place whose only way out is `onCancel`,
 * the dialog's own answer to Escape.
 */
function OnDemand({ open, title, onCancel, reload, children }: { open: boolean; title: string; onCancel: () => void; reload: () => void; children: ReactNode }) {
  const asked = useRef(false)
  if (open) asked.current = true
  if (!asked.current) return null
  const standIn = (body: ReactNode) => (
    // The close event after a cancel arrives once `open` is false: it is not a second cancel.
    <Dialog open={open} onClose={() => { if (open) onCancel() }} title={title} lightDismiss={false}>
      {body}
    </Dialog>
  )
  return (
    <LoadBoundary
      reload={reload}
      loading={standIn(<p role="status" className="text-sm text-[var(--adf-ui-text-muted)]">Loading…</p>)}
      failed={(retry) => standIn(<LoadFailed what="This dialog" retry={retry} />)}
    >
      {children}
    </LoadBoundary>
  )
}

function OwnerMismatch() {
  const open = useAppStore((s) => s.ownerMismatchDialogOpen)
  const setOpen = useAppStore((s) => s.setOwnerMismatchDialogOpen)
  const { closeFile } = useAdfFile()
  return (
    <OnDemand open={open} title="Different Owner" reload={OwnerMismatchDialog.reload} onCancel={() => { setOpen(false); void closeFile() }}>
      <OwnerMismatchDialog />
    </OnDemand>
  )
}

/** A safety gate: only the loaded dialog can accept, claim or start. */
function AgentReview() {
  const agentOpen = useAppStore((s) => s.agentReviewDialogOpen)
  const templateMode = useAppStore((s) => s.templateReview !== null)
  const reviewedPathRef = useRef<string | null>(null)
  useEffect(() => {
    if (agentOpen) reviewedPathRef.current = useDocumentStore.getState().filePath
  }, [agentOpen])
  const cancel = () => {
    const app = useAppStore.getState()
    if (app.templateReview) app.closeTemplateReview(false)
    else app.setAgentReviewDialog(false)
  }
  return (
    <OnDemand open={templateMode || agentOpen} title="Review Agent" reload={AgentReviewDialog.reload} onCancel={cancel}>
      <AgentReviewDialog reviewedPathRef={reviewedPathRef} />
    </OnDemand>
  )
}

function ProviderSetup() {
  const open = useAppStore((s) => s.providerSetupRequest !== null)
  const resolve = useAppStore((s) => s.resolveProviderSetup)
  return (
    <OnDemand open={open} title="Provider" reload={ProviderSetupDialog.reload} onCancel={() => resolve(null)}>
      <ProviderSetupDialog />
    </OnDemand>
  )
}

function ShareAgent() {
  const open = useAppStore((s) => s.shareDialogFilePath !== null)
  const close = useAppStore((s) => s.closeShareDialog)
  return (
    <OnDemand open={open} title="Share" reload={ShareAgentDialog.reload} onCancel={close}>
      <ShareAgentDialog />
    </OnDemand>
  )
}

/** The dialogs most sessions never open. Mounted once in AppShell. */
export function OnDemandDialogs() {
  return (
    <>
      <OwnerMismatch />
      <AgentReview />
      <ProviderSetup />
      <ShareAgent />
    </>
  )
}
