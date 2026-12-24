// Chat dialogs: deny-with-reason and full approval details.

import { useState } from 'react'
import { Box, Text } from 'ink'
import { useTheme } from '../../app/theme'
import { useKeys } from '../../app/keys'
import { useActions } from '../../state/store'
import { useAgent } from '../../state/hooks'
import { Modal } from '../../ui/Modal'
import { TextInput } from '../../ui/TextInput'
import type { OverlayProps } from '../types'
import type { TaskListEntry } from '../../api/types'
import { useDaemonData } from '../inspect/hooks'
import { DETAILS_OVERLAY, FEEDBACK_OVERLAY as DENY_OVERLAY, alwaysApprove, alwaysBlocked, taskLines, taskView } from './approvals'

export { DENY_OVERLAY, DETAILS_OVERLAY }

interface TaskOverlayProps {
  agentId: string
  taskId: string
  tool: string
  /** The call, when the overlay opens from a list of its own. */
  task?: TaskListEntry
}

function taskProps(props: OverlayProps): TaskOverlayProps {
  return (props.overlay.props ?? {}) as unknown as TaskOverlayProps
}

export function DenyOverlay(props: OverlayProps) {
  const theme = useTheme()
  const actions = useActions()
  const { agentId, taskId, tool } = taskProps(props)
  const [reason, setReason] = useState('')
  return (
    <Modal
      title={`Reject ${tool} with feedback`}
      width={Math.min(props.width - 4, 72)}
      onClose={props.close}
      hints={[{ keys: 'enter', label: 'reject' }, { keys: 'esc', label: 'cancel' }]}
    >
      <Text color={theme.color.muted}>Tell the agent why, or what to do instead (it sees this text):</Text>
      <Box borderStyle={theme.ascii ? 'classic' : 'single'} borderColor={theme.color.border} paddingX={1}>
        <TextInput
          value={reason}
          onChange={setReason}
          focused
          keyLayer="overlay"
          maxRows={3}
          placeholder="feedback for the agent (Enter rejects; empty = no feedback)"
          onSubmit={text => {
            props.close()
            void actions.resolveTask(agentId, taskId, 'deny', text.trim() || undefined)
          }}
        />
      </Box>
    </Modal>
  )
}

export function ApprovalDetailsOverlay(props: OverlayProps) {
  const theme = useTheme()
  const actions = useActions()
  const { agentId, taskId, tool, task: listed } = taskProps(props)
  const agent = useAgent(agentId)
  const known = agent?.pendingTasks.find(t => t.id === taskId) ?? listed
  // What a live event left out is on the stored row.
  const stored = useDaemonData(known && !taskView(known).complete ? `${agentId}:${taskId}` : null, c => c.task(agentId, taskId))
  const task = stored.data?.task.status === 'pending_approval' ? { ...known, ...stored.data.task } as TaskListEntry : known
  const dialogWidth = Math.min(props.width - 4, 96)
  const lines = task ? taskLines(task, Math.max(8, dialogWidth - 4)) : ['No longer pending.']
  const text = lines.join('\n')
  const room = Math.max(3, props.height - 13)
  const [scrolled, setTop] = useState(0)
  const maxTop = Math.max(0, lines.length - room)
  const top = Math.min(scrolled, maxTop)
  // The text whose end was on screen. Another text, such as arguments that came later, is read anew.
  const [readText, setReadText] = useState<string | null>(null)
  const read = top >= maxTop || readText === text
  const missing = task ? taskView(task).missing : undefined
  const ready = !!task && read && !missing
  const scrollTo = (next: number) => {
    setTop(Math.max(0, Math.min(maxTop, next)))
    if (next >= maxTop) setReadText(text)
  }

  useKeys((input, key) => {
    if (key.escape) { props.close(); return true }
    if ((input === 'y' || input === 'a') && task && !ready) {
      actions.toast(missing ? `This call cannot be approved here: ${missing}` : 'Read to the end first (PgDn).', 'warn', 3000)
      return true
    }
    if (input === 'y' && task) { props.close(); void actions.resolveTask(agentId, taskId, 'approve'); return true }
    if (input === 'a' && task) { props.close(); void alwaysApprove(actions, agentId, agent?.summary.handle || agent?.summary.name || agentId, task); return true }
    if (input === 'n' && task) { props.close(); void actions.resolveTask(agentId, taskId, 'deny'); return true }
    if (input === 'f' && task) { props.close(); actions.pushOverlay({ kind: DENY_OVERLAY, props: { agentId, taskId, tool } }); return true }
    if (key.downArrow || input === 'j') { scrollTo(top + 1); return true }
    if (key.upArrow || input === 'k') { scrollTo(top - 1); return true }
    if (key.pageDown) { scrollTo(top + room); return true }
    if (key.pageUp) { scrollTo(top - room); return true }
    if (key.end || input === 'G') { scrollTo(maxTop); return true }
    if (key.home || input === 'g') { scrollTo(0); return true }
    return true
  }, { layer: 'overlay' })

  return (
    <Modal
      title={`Approval · ${tool}`}
      width={dialogWidth}
      hints={task ? [...(ready ? [{ keys: 'y', label: 'approve' }, ...(alwaysBlocked(task) ? [] : [{ keys: 'a', label: 'always' }])] : []), { keys: 'n', label: 'reject' }, { keys: 'f', label: 'feedback' }, { keys: 'esc', label: 'close' }] : [{ keys: 'esc', label: 'close' }]}
    >
      <Text color={theme.color.muted} wrap="truncate-end">task {taskId}{task?.origin ? ` · from ${task.origin}` : ''}</Text>
      {task && alwaysBlocked(task) ? <Text color={theme.color.dim} wrap="truncate-end">Always approve is not offered: {alwaysBlocked(task)}</Text> : null}
      <Box flexDirection="column" marginTop={1}>
        {lines.slice(top, top + room).map((line, i) => <Text key={top + i} color={theme.color.text} wrap="truncate-end">{line || ' '}</Text>)}
      </Box>
      {lines.length > room ? <Text color={ready ? theme.color.dim : theme.color.warn} wrap="truncate-end">lines {top + 1}-{Math.min(lines.length, top + room)} of {lines.length}{read ? '' : '. Read to the end to approve (PgDn).'}</Text> : null}
    </Modal>
  )
}
