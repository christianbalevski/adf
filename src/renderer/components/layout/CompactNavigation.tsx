import { useEffect } from 'react'
import { useAppStore } from '../../stores/app.store'
import { unreadFinished, useApprovalsStore } from '../../stores/approvals.store'
import { reportFailure } from '../../stores/failure-notices.store'
import { useCompactNavigationStore } from '../../stores/compact-navigation.store'
import { ApprovalsMenu } from './ApprovalsMenu'

export function AgentsButton() {
  const open = useCompactNavigationStore(s => s.panel === 'agents')
  return <button type="button" className="phone-icon" aria-label="Agents" aria-haspopup="dialog"
    aria-controls="compact-agent-list" aria-expanded={open}
    onClick={() => useCompactNavigationStore.getState().setPanel('agents')}>
    <svg aria-hidden="true" viewBox="0 0 24 24" width="23" height="23" fill="none" stroke="currentColor" strokeLinecap="round" strokeWidth="2">
      <path d="M3 6h18M3 12h13M3 18h18" />
    </svg>
  </button>
}

export function AlertsButton() {
  const finished = useAppStore(s => s.finishedNotificationsEnabled)
  const count = useApprovalsStore(s => s.approvals.length)
  const unread = useApprovalsStore(s => finished && unreadFinished(s.history, s.seenAt) > 0)
  return <button type="button" className="phone-icon relative" aria-label={count ? `Notifications, ${count} pending` : unread ? 'Notifications, unread' : 'Notifications'}
    aria-haspopup="dialog" onClick={() => useApprovalsStore.getState().setPanelOpen(true)}>
    <svg aria-hidden="true" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M18 9a6 6 0 0 0-12 0c0 6-3 6-3 8h18c0-2-3-2-3-8M10 20a2.3 2.3 0 0 0 4 0" />
    </svg>
    {(count > 0 || unread) && <span className="phone-alert-dot">{count || ''}</span>}
  </button>
}

export function CompactNavigation() {
  // Keep an explicit wake lock alive while navigating away from agent details.
  const awake = useCompactNavigationStore(s => s.awake)
  useEffect(() => {
    if (!awake) return
    let disposed = false
    let lock: WakeLockSentinel | undefined
    const reset = () => useCompactNavigationStore.setState({ awake: false })
    void navigator.wakeLock.request('screen').then(value => {
      if (disposed) { void value.release(); return }
      lock = value
      value.addEventListener('release', () => { if (!disposed) reset() }, { once: true })
    }).catch(error => {
      if (!disposed) { reset(); reportFailure('Could not keep the screen awake', error) }
    })
    return () => { disposed = true; void lock?.release(); reset() }
  }, [awake])
  const settings = useAppStore(s => s.showSettings)
  const mesh = useAppStore(s => s.showMeshGraph)
  const home = useAppStore(s => s.showHome)
  const app = useAppStore.getState()
  const active = settings ? 'Settings' : mesh ? 'Mesh' : home ? 'Home' : null
  const tabs = [
    { name: 'Home', path: 'M3 10 12 3l9 7v10a1 1 0 0 1-1 1h-5v-7H9v7H4a1 1 0 0 1-1-1Z', open: () => app.setShowHome(true) },
    { name: 'Mesh', path: 'M12 2 21 7v10l-9 5-9-5V7ZM3 7l9 5 9-5M12 12v10', open: () => {
      app.setShowSettings(false)
      app.setShowMeshGraph(true)
    } },
    { name: 'Settings', path: 'M4 7h4m4 0h8M4 17h8m4 0h4M12 7a2 2 0 1 1-4 0 2 2 0 1 1 4 0Zm4 10a2 2 0 1 1-4 0 2 2 0 1 1 4 0Z', open: () => app.setShowSettings(true) },
  ]
  return <nav aria-label="Application navigation" className="phone-tabs">
    {tabs.map(tab => <button key={tab.name} type="button" data-page={tab.name} aria-current={active === tab.name ? 'page' : undefined}
      onClick={() => { useCompactNavigationStore.getState().setPanel(null); tab.open() }}>
      <svg aria-hidden="true" width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" strokeLinecap="round"><path d={tab.path} /></svg>
      {tab.name}
    </button>)}
    <ApprovalsMenu mobile />
  </nav>
}
