import { create } from 'zustand'
import type { AdfApi } from '../../preload/api'
import type { InboxCounts } from '../../shared/types/adf-v02.types'

const EMPTY_COUNTS: InboxCounts = { unread: 0, read: 0, archived: 0 }

interface InboxStore {
  /** The open agent's inbox by status. The inbox panel reads its own page of messages. */
  counts: InboxCounts
  countStatus: 'loading' | 'ready' | 'failed'
  refreshCounts: (api: Pick<AdfApi, 'getInbox'>) => void
  clear: () => void
}

// The badge and the panel's retry button share one request sequence. Switching
// agents invalidates pending reads, including retries from the previous panel.
export const useInboxStore = create<InboxStore>((set, get) => {
  let latest = 0
  return {
    counts: EMPTY_COUNTS,
    countStatus: 'loading',
    refreshCounts: (api) => {
      const call = ++latest
      if (get().countStatus === 'failed') set({ countStatus: 'loading' })
      api?.getInbox().then(({ inbox }) => {
        if (call !== latest) return
        if (inbox?.counts) set({ counts: inbox.counts, countStatus: 'ready' })
        else set({ countStatus: 'failed' })
      }).catch(() => {
        if (call === latest) set({ countStatus: 'failed' })
      })
    },
    clear: () => {
      latest++
      set({ counts: EMPTY_COUNTS, countStatus: 'loading' })
    }
  }
})
