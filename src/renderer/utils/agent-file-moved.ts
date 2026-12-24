import type { RuntimeId } from '../../shared/runtime-tag'
import { useAgentStore } from '../stores/agent.store'
import { useDocumentStore } from '../stores/document.store'

/**
 * An .adf file was renamed or moved. The open one stays the same document:
 * its forms, their unsaved text and its waiting writes stay with it.
 */
export function agentFileMoved(oldPath: string, newPath: string, runtimeId: RuntimeId): void {
  if (oldPath === newPath) return
  const { filePath, runtimeId: open } = useDocumentStore.getState()
  useDocumentStore.getState().moveAgentFile(oldPath, newPath, runtimeId)
  if (filePath !== oldPath || open !== runtimeId) return
  // The "changed elsewhere" notice holds the user's version of the config.
  const { configConflict, setConfigConflict } = useAgentStore.getState()
  if (configConflict?.owner === oldPath) setConfigConflict({ ...configConflict, owner: newPath })
}
