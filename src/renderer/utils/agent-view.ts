import { useDocumentStore } from '../stores/document.store'
import { isAgentSwitching } from '../stores/editor-tabs.store'
import { reportFailure } from '../stores/failure-notices.store'

/** Identity of one foreground view, not merely a file name: it stays when the file is renamed. */
export function captureAgentView() {
  const { filePath, runtimeId, viewGeneration } = useDocumentStore.getState()
  return { filePath, runtimeId, viewGeneration }
}

export type AgentView = ReturnType<typeof captureAgentView>

export function isCurrentAgentView(view: AgentView): boolean {
  const now = useDocumentStore.getState()
  return !isAgentSwitching() && view.runtimeId === now.runtimeId && view.viewGeneration === now.viewGeneration
}

/**
 * A call without an agent argument reaches the agent main has open, which
 * changes before the panels do. False, and said: `what` was not saved.
 */
export function agentIsSettled(what: string, view: AgentView = captureAgentView()): boolean {
  if (isCurrentAgentView(view)) return true
  reportFailure(`${what} not saved`, 'Another agent was opened.')
  return false
}
