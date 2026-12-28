import { create } from 'zustand'
import type { AgentSubTab, RightPanel } from './app.store'
import { reportFailure } from './failure-notices.store'

// The screen lock being requested or held. Null once it is released.
let wakeLock: Promise<WakeLockSentinel> | null = null

/** Touch navigation is session state; desktop layout preferences stay intact. */
export const useCompactNavigationStore = create<{
  panel: 'agents' | 'details' | null
  rightPanel: RightPanel
  agentSubTab: AgentSubTab
  awake: boolean
  chatTabActive: boolean
  /** Offered by the open chat when there is nothing to switch in its toolbar. */
  addInnerLoop?: () => void
  setPanel: (panel: 'agents' | 'details' | null) => void
  /** Keep the screen on, until turned off or the browser releases the lock. */
  setAwake: (awake: boolean) => void
}>((set) => ({
  panel: null,
  rightPanel: 'overview',
  agentSubTab: 'config',
  awake: false,
  chatTabActive: true,
  setPanel: panel => set({ panel }),
  setAwake: awake => {
    if (awake === (wakeLock !== null)) return
    if (!awake) {
      const held = wakeLock
      wakeLock = null
      set({ awake: false })
      void held?.then(lock => lock.release()).catch(() => { /* the request failed: nothing to release */ })
      return
    }
    const request = navigator.wakeLock.request('screen')
    wakeLock = request
    set({ awake: true })
    // A later request, or none, may have replaced this one by the time it settles.
    const ended = () => {
      if (wakeLock !== request) return false
      wakeLock = null
      set({ awake: false })
      return true
    }
    request.then(lock => lock.addEventListener('release', ended, { once: true }),
      error => { if (ended()) reportFailure('Could not keep the screen awake', error) })
  },
}))
