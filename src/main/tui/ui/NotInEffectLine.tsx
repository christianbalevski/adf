import { Text } from 'ink'
import { useTheme } from '../app/theme'
import { notInEffectText } from '../state/model'
import { wrapText } from './text'
import type { ModelNotInEffect } from '../../../shared/utils/model-not-in-effect'

/** Why a loop does not run its saved model, and what to do, in at most `rows` rows; nothing when it does. */
export function NotInEffectLine({ state, width, rows }: { state: ModelNotInEffect | undefined; width: number; rows?: number }) {
  const theme = useTheme()
  return state ? <Text color={theme.color.warn} wrap="truncate-end">{wrapText(notInEffectText(state), width).slice(0, rows).join('\n')}</Text> : null
}
