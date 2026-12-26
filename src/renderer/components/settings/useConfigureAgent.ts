import { useAdfFile } from '../../hooks/useAdfFile'
import { useAppStore } from '../../stores/app.store'
import { useSettingsRuntimeId } from './settings-runtime'

/** Opens an agent of the runtime that Settings shows, on its Config tab. Answers why it was not opened, or null. */
export function useConfigureAgent(): (filePath: string) => Promise<string | null> {
  const runtime = useSettingsRuntimeId()
  const { openFile } = useAdfFile()
  return async (filePath) => {
    try {
      const result = await openFile(filePath, runtime ?? undefined)
      // Not opened (or sent to its own window): the agent on screen is still the previous one.
      if (!result?.success) return result && !('overtaken' in result) ? result.error || 'The agent could not be opened.' : null
      const app = useAppStore.getState()
      app.setShowSettings(false)
      app.setRightPanel('agent')
      app.setAgentSubTab('config')
      return null
    } catch (e) {
      return String(e)
    }
  }
}
