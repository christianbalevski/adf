/**
 * Text of an .adf file in the config form. An imported file is untrusted, and
 * its form is open before its review is accepted.
 */
import type { McpServerConfig } from '../../../shared/types/adf-v02.types'
import { serverCommand } from '../../../shared/utils/review-mcp'
import { cleanText, shownCommand } from '../../../shared/utils/review-text'

/** Under an input: its text without the characters that hide or reorder it. Nothing when it has none. */
export function HiddenTextNote({ value }: { value: string | undefined }) {
  const text = (value ?? '').replace(/\s+/g, ' ')
  const clean = cleanText(text)
  if (clean === text) return null
  return (
    <p className="mt-0.5 text-[10px] text-amber-700 dark:text-amber-400">
      This has characters that hide or reorder text. Without them:{' '}
      <code className="font-mono [overflow-wrap:anywhere]">{clean}</code>
    </p>
  )
}

/** The command a stdio server starts, with its arguments. */
export function ServerCommand({ server }: { server: McpServerConfig }) {
  const command = server.transport === 'http' ? undefined : serverCommand(server)
  if (!command) return null
  const { text, shortenedFrom } = shownCommand(command)
  return (
    <p className="text-[10px] text-[var(--adf-ui-text-subtle)]">
      Starts: <code className="font-mono [overflow-wrap:anywhere]">{text}</code>
      {shortenedFrom !== undefined && <span className="italic"> shortened, {shortenedFrom} characters</span>}
    </p>
  )
}
