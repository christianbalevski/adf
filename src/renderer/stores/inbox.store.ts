import { create } from 'zustand'
import type { InboxCounts } from '../../shared/types/adf-v02.types'
import type { RendererOutboxMessage } from '../../shared/types/adf.types'

const EMPTY_COUNTS: InboxCounts = { unread: 0, read: 0, archived: 0 }

interface InboxStore {
  /** The open agent's inbox by status. The inbox panel reads its own page of messages. */
  counts: InboxCounts
  outboxMessages: RendererOutboxMessage[]

  /** Null: no agent open. */
  setCounts: (counts: InboxCounts | null) => void
  clear: () => void
  setOutboxMessages: (messages: RendererOutboxMessage[]) => void
}

export const useInboxStore = create<InboxStore>((set) => ({
  counts: EMPTY_COUNTS,
  outboxMessages: [],

  setCounts: (counts) => set({ counts: counts ?? EMPTY_COUNTS }),
  clear: () => set({ counts: EMPTY_COUNTS, outboxMessages: [] }),
  setOutboxMessages: (messages) => set({ outboxMessages: messages })
}))
