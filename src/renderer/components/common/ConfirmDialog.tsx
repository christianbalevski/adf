/**
 * The one confirmation for risky actions: a title, what will happen, and a
 * button named for the action ("Replace owner", "Allow host access"), never
 * OK or Yes. Cancel is always there. Low-risk removals use an Undo toast
 * instead (settings-save.tsx).
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { Dialog } from './Dialog'
import { Button } from '../ui'
import { useReadToEnd } from '../agent/ApprovalText'

export interface ConfirmOptions {
  title: string
  /** What happens, in one or two sentences. */
  body: React.ReactNode
  /** What each server runs (describeHostCommand), shown whole under the body. The button works once its end was on screen. */
  hostCommands?: string[]
  /** The verb on the button: "Replace owner", "Allow host access", "Revoke". */
  confirmLabel: string
  /** Danger tone on the button (a loss), rather than primary (a grant). */
  danger?: boolean
  /** A statement the user must tick before the button works: an explicit acceptance of the risk. */
  acknowledge?: string
  /** The button does not work yet, and the dialog does not close. */
  paused?: boolean
  /** Another name for Cancel, where it only puts the question off. */
  cancelLabel?: string
  /** One more answer. It needs no reading to the end, and waits only for `paused`. */
  extra?: { label: string; onAnswer: () => void }
}

export function ConfirmDialog({ options, onAnswer }: { options: ConfirmOptions | null; onAnswer: (confirmed: boolean) => void }) {
  const [acknowledged, setAcknowledged] = useState(false)
  useEffect(() => { setAcknowledged(false) }, [options])
  const commands = options?.hostCommands ?? []
  const { box, read } = useReadToEnd(commands.join('\n'))
  const unread = commands.length > 0 && !read
  const blocked = unread || !!options?.paused || (!!options?.acknowledge && !acknowledged)
  return (
    <Dialog open={!!options} onClose={() => onAnswer(false)} title={options?.title ?? ''} lightDismiss={false} preventClose={options?.paused}>
      <div className="space-y-4">
        <div className="text-[13px] leading-5 text-[var(--adf-ui-text-muted)]">{options?.body}</div>
        {commands.length > 0 && (
          <ul ref={box} tabIndex={0} className="max-h-[40dvh] overflow-y-auto font-mono text-[12px] text-[var(--adf-ui-text-muted)]">
            {/* The rest of a long line hangs under it, so it cannot pass for a line of its own. */}
            {commands.map((line, i) => <li key={i} className="whitespace-break-spaces pl-[2ch] -indent-[2ch] [overflow-wrap:anywhere]">{line}</li>)}
          </ul>
        )}
        {options?.acknowledge && (
          <label className="flex items-start gap-2 text-[13px] leading-5 text-[var(--adf-ui-text)]">
            <input type="checkbox" className="mt-1" checked={acknowledged} onChange={(e) => setAcknowledged(e.target.checked)} />
            <span>{options.acknowledge}</span>
          </label>
        )}
        <div className="flex justify-end gap-2">
          {unread && <span className="min-w-0 flex-1 self-center text-[12px] text-[var(--adf-ui-text-muted)]">Read to the end to allow</span>}
          {options?.extra && <Button onClick={options.extra.onAnswer} disabled={options.paused}>{options.extra.label}</Button>}
          <Button onClick={() => onAnswer(false)} variant="ghost">{options?.cancelLabel ?? 'Cancel'}</Button>
          <Button onClick={() => onAnswer(true)} variant={options?.danger ? 'danger' : 'primary'} disabled={blocked} autoFocus={!options?.acknowledge}>
            {options?.confirmLabel}
          </Button>
        </div>
      </div>
    </Dialog>
  )
}

/**
 * `const [confirmDialog, confirm] = useConfirm()`: render `confirmDialog`
 * once, and `await confirm({...})` resolves true only when the action button
 * was pressed.
 */
export function useConfirm(): [React.ReactNode, (options: ConfirmOptions) => Promise<boolean>] {
  const [options, setOptions] = useState<ConfirmOptions | null>(null)
  const resolver = useRef<((confirmed: boolean) => void) | null>(null)
  const confirm = useCallback((next: ConfirmOptions) => new Promise<boolean>((resolve) => {
    resolver.current?.(false)
    resolver.current = resolve
    setOptions(next)
  }), [])
  const answer = useCallback((confirmed: boolean) => {
    resolver.current?.(confirmed)
    resolver.current = null
    setOptions(null)
  }, [])
  return [<ConfirmDialog options={options} onAnswer={answer} />, confirm]
}

/** Turning on host access (Settings → Compute, and Allow on an MCP server's Runs on). */
export const HOST_ACCESS_CONFIRM: ConfirmOptions = {
  title: 'Allow host access',
  body: 'Host execution bypasses container isolation: approved MCP servers, and agents given host access, run commands directly on the host, with its files and network.',
  confirmLabel: 'Allow host access',
  danger: true,
}

/** Running every MCP server on this computer (settings.compute.mcpOnHost): an explicit acceptance. */
export const MCP_ON_HOST_CONFIRM: ConfirmOptions = {
  title: 'Run MCP servers on the host',
  body: 'MCP servers will run directly on the host instead of in a container, including servers your agents install. They can read and change your files, use your network, and run programs as you. This also turns on Host access: agents given host access, and approved servers, run on the host too. Servers set to run in the container, and agents with their own container, stay in a container.',
  acknowledge: 'I understand the risk, and accept it for every MCP server.',
  confirmLabel: 'Run on the host',
  danger: true,
}
