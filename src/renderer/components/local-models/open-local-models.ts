import type { RuntimeId } from '../../../shared/runtime-tag'
import { useAppStore } from '../../stores/app.store'
import { requestSettingsRuntime } from '../../stores/settings-runtime.store'

/** Open Settings → Local models; on the server of `runtimeId`, else of the open agent. */
export function openLocalModels(runtimeId?: RuntimeId | null): void {
  if (runtimeId) requestSettingsRuntime(runtimeId)
  useAppStore.getState().openSettingsAt('local-models')
}
