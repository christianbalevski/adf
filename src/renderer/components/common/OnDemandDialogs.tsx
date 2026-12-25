import { Component, lazy, Suspense, useEffect, useRef, type ReactNode } from 'react'
import { Dialog } from './Dialog'
import { useAppStore } from '../../stores/app.store'
import { useDocumentStore } from '../../stores/document.store'
import { useAdfFile } from '../../hooks/useAdfFile'

const OwnerMismatchDialog = lazy(() => import('./OwnerMismatchDialog').then((m) => ({ default: m.OwnerMismatchDialog })))
const AgentReviewDialog = lazy(() => import('./AgentReviewDialog').then((m) => ({ default: m.AgentReviewDialog })))
const ProviderSetupDialog = lazy(() => import('./ProviderSetupDialog').then((m) => ({ default: m.ProviderSetupDialog })))
const ShareAgentDialog = lazy(() => import('./ShareAgentDialog').then((m) => ({ default: m.ShareAgentDialog })))

class LoadBoundary extends Component<{ fallback: ReactNode; children: ReactNode }, { failed: boolean }> {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  componentDidCatch(error: Error) {
    console.error('[OnDemandDialogs] A dialog could not be shown:', error)
  }

  render() {
    return this.state.failed ? this.props.fallback : this.props.children
  }
}

/**
 * Loads a dialog the first time it is asked for. It stays mounted after that:
 * the dialogs finish work after they close. Until it is there, and for good
 * if it cannot load, a modal stands in its place whose only way out is
 * `onCancel`, the dialog's own answer to Escape.
 */
function OnDemand({ open, title, onCancel, children }: { open: boolean; title: string; onCancel: () => void; children: ReactNode }) {
  const asked = useRef(false)
  if (open) asked.current = true
  if (!asked.current) return null
  const standIn = (text: string) => (
    // The close event after a cancel arrives once `open` is false: it is not a second cancel.
    <Dialog open={open} onClose={() => { if (open) onCancel() }} title={title} lightDismiss={false}>
      <p role="status" className="text-sm text-[var(--adf-ui-text-muted)]">{text}</p>
    </Dialog>
  )
  return (
    <LoadBoundary fallback={standIn('Could not load. Reload Studio and try again.')}>
      <Suspense fallback={standIn('Loading…')}>{children}</Suspense>
    </LoadBoundary>
  )
}

function OwnerMismatch() {
  const open = useAppStore((s) => s.ownerMismatchDialogOpen)
  const setOpen = useAppStore((s) => s.setOwnerMismatchDialogOpen)
  const { closeFile } = useAdfFile()
  return (
    <OnDemand open={open} title="Different Owner" onCancel={() => { setOpen(false); void closeFile() }}>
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
    <OnDemand open={templateMode || agentOpen} title="Review Agent" onCancel={cancel}>
      <AgentReviewDialog reviewedPathRef={reviewedPathRef} />
    </OnDemand>
  )
}

function ProviderSetup() {
  const open = useAppStore((s) => s.providerSetupRequest !== null)
  const resolve = useAppStore((s) => s.resolveProviderSetup)
  return (
    <OnDemand open={open} title="Provider" onCancel={() => resolve(null)}>
      <ProviderSetupDialog />
    </OnDemand>
  )
}

function ShareAgent() {
  const open = useAppStore((s) => s.shareDialogFilePath !== null)
  const close = useAppStore((s) => s.closeShareDialog)
  return (
    <OnDemand open={open} title="Share" onCancel={close}>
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
