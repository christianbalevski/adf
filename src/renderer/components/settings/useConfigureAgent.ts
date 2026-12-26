import { useAdfFile } from '../../hooks/useAdfFile'
import { useAppStore } from '../../stores/app.store'
import { openConfigSection } from '../../utils/open-config-section'
import { useSettingsRuntimeId } from './settings-runtime'

/**
 * Opens an agent of the runtime that Settings shows, on its Config tab, at
 * `section` when given. Answers why it could not be opened, or null: it is
 * open, or it went to its own window, or another open came after this one.
 */
export function useConfigureAgent(): (filePath: string, section?: string) => Promise<string | null> {
  const runtime = useSettingsRuntimeId()
  const { openFile } = useAdfFile()
  return async (filePath, section) => {
    try {
      const result = await openFile(filePath, runtime ?? undefined)
      // The agent on screen is still the previous one.
      if (!result?.success) return result && !('overtaken' in result) ? result.error || 'The agent could not be opened.' : null
      const app = useAppStore.getState()
      app.setShowSettings(false)
      if (section) openConfigSection(section)
      else app.expandRightPanelToTab('agent', 'config')
      return null
    } catch (e) {
      return e instanceof Error ? e.message : String(e)
    }
  }
}
