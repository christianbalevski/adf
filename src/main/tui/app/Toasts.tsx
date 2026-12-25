import { Box, Text } from 'ink'
import { useTheme } from './theme'
import { useToasts } from '../state/hooks'
import { truncate, wrapText } from '../ui/text'
import type { Toast, ToastLevel } from '../state/types'

/** The rows of the notifications: each wrapped, `max` rows in all, the newest first in line for them. */
export function toastRows(toasts: readonly Toast[], width: number, max = 3): Array<{ toast: Toast; text: string; first: boolean }> {
  const w = Math.max(10, width - 4)
  const rows: ReturnType<typeof toastRows> = []
  for (const toast of [...toasts].reverse()) {
    const free = max - rows.length
    if (free === 0) break
    const lines = wrapText(toast.text, w)
    const shown = lines.length > free ? [...lines.slice(0, free - 1), lines.slice(free - 1).join(' ')] : lines
    rows.unshift(...shown.map((text, i) => ({ toast, text: truncate(text, w), first: i === 0 })))
  }
  return rows
}

/** Notifications above the status bar, newest last. Errors stay longest. */
export function Toasts({ width }: { width: number }) {
  const theme = useTheme()
  const toasts = useToasts()
  if (toasts.length === 0) return null
  const color = (level: ToastLevel) =>
    level === 'error' ? theme.color.error : level === 'warn' ? theme.color.warn : level === 'success' ? theme.color.success : theme.color.info
  const glyph = (level: ToastLevel) =>
    level === 'error' ? theme.glyph.cross : level === 'warn' ? theme.glyph.warn : level === 'success' ? theme.glyph.check : theme.glyph.bullet
  return (
    <Box flexDirection="column" width={width}>
      {toastRows(toasts, width).map(({ toast: t, text, first }, i) => (
        <Text key={i} wrap="truncate-end">
          <Text color={color(t.level)} bold> {first ? glyph(t.level) : ' '} </Text>
          <Text color={t.level === 'error' ? theme.color.error : theme.color.text}>{text}</Text>
        </Text>
      ))}
    </Box>
  )
}
