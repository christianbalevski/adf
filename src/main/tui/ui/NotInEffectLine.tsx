import { Text } from 'ink'
import { useTheme } from '../app/theme'
import { notInEffectText } from '../state/model'
import type { ModelNotInEffect } from '../../../shared/utils/model-not-in-effect'

/** Why a loop does not run its saved model, and what to do; nothing when it does. */
export function NotInEffectLine({ state }: { state: ModelNotInEffect | undefined }) {
  const theme = useTheme()
  return state ? <Text color={theme.color.warn} wrap="wrap">{notInEffectText(state)}</Text> : null
}
