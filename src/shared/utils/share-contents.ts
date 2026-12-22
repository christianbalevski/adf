import type { ShareContents } from '../types/ipc.types'

/** What an IPC caller asked a shared copy to carry. Absent or invalid is 'agent', the private choice. */
export function shareContents(raw: unknown): ShareContents {
  return raw === 'full' ? 'full' : 'agent'
}
