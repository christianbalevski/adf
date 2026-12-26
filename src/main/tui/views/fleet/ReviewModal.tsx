// The review of one agent file: what it can do here, which of its code is
// authorized, and limited access, on for an agent of someone else. Shown by
// the folder dialog and by /load.

import { useEffect, useState } from 'react'
import { Text } from 'ink'
import { useTheme } from '../../app/theme'
import { useKeys } from '../../app/keys'
import { Modal } from '../../ui/Modal'
import type { ReviewInfo } from '../../api/types'
import type { OverlayProps } from '../types'
import { cjs } from '../../interop'
import * as limitedAccessNs from '../../../../shared/utils/limited-access'
import * as reviewTextNs from '../../../../shared/utils/review-text'
import { wrap } from '../../templates/model'
import { LinesView } from '../inspect/LinesView'
import type { Line } from '../inspect/format'
import { limitedAccessLines, reviewLines, type LimitAccessOverlayProps, type ReviewOverlayProps } from './review'

const { LIMITED_ACCESS, LIMITED_ACCESS_NOTE, limitedAccessChoice } = cjs(limitedAccessNs)
const { cleanText } = cjs(reviewTextNs)

export interface ReviewModalProps {
  title: string
  filePath: string
  intro: string
  info: ReviewInfo | null
  error?: string
  notice?: string
  busy?: string | null
  width: number
  height: number
  onAccept: (limitAccess: boolean) => void
  onBack: () => void
}

export function ReviewModal({ title, filePath, intro, info, error, notice, busy, width, height, onAccept, onBack }: ReviewModalProps) {
  const theme = useTheme()
  const choice = info ? limitedAccessChoice(info.summary) : null
  const [limited, setLimited] = useState(choice?.preselected ?? false)
  // Another file, or the file as it is now: its own preselection.
  useEffect(() => { setLimited(choice?.preselected ?? false) }, [info])

  useKeys((input, key) => {
    if (busy) return true
    if (key.escape || input === 'n' || input === 'N' || (key.ctrl && input === 'c')) { onBack(); return true }
    if ((key.return || input === 'y' || input === 'Y') && info) { onAccept(!!choice && limited); return true }
    if (input === 'l' && choice) { setLimited(!limited); return true }
    return false
  }, { layer: 'overlay' })

  const inner = width - 4
  const text = (value: string, tone: Line[number]['tone'], indent = '  '): Line[] => wrap(value, inner - indent.length).map(line => [{ text: `${indent}${line}`, tone }])
  const lines: Line[] = info
    ? [
        ...reviewLines(info).flatMap((line, i) => text(line, i === 0 ? 'text' : line.startsWith('Authorized code: ') ? 'warn' : 'muted', i === 0 ? '' : '  ')),
        ...(limited ? limitedAccessLines(info).flatMap((line, i) => text(line, i === 0 ? 'text' : 'muted', i === 0 ? '' : '  ')) : []),
      ]
    : []
  return (
    <Modal
      title={title}
      width={width}
      hints={error ? [{ keys: 'esc', label: 'back' }] : [
        { keys: 'y enter', label: 'accept + load' },
        ...(choice ? [{ keys: 'l', label: limited ? 'accept as it is' : 'limit access' }] : []),
        { keys: 'up down', label: 'scroll' },
        { keys: 'n esc', label: 'back' },
      ]}
    >
      <Text color={theme.color.muted} wrap="truncate-middle">{cleanText(filePath)}</Text>
      <Text color={theme.color.muted} wrap="wrap">{intro}</Text>
      {notice ? <Text color={theme.color.warn} wrap="wrap">{notice}</Text> : null}
      {choice ? <Text color={limited ? theme.color.success : theme.color.warn}>{LIMITED_ACCESS}: {limited ? 'on' : 'off, accepted as it is'}</Text> : null}
      <Text> </Text>
      {error
        ? <Text color={theme.color.error} wrap="wrap">Could not read it: {error}</Text>
        : info
          ? <LinesView lines={lines} width={inner} height={Math.min(Math.max(6, height - 14), lines.length + 1)} keyLayer="overlay" active={!busy} />
          : <Text color={theme.color.muted}>Reading it…</Text>}
      {busy ? <Text color={theme.color.muted}>{busy}</Text> : null}
    </Modal>
  )
}

/** What limited access changes on an accepted agent, before it does. */
export function LimitAccessOverlay({ overlay, close, width, height }: OverlayProps) {
  const { name, changes, stops, onResolve } = overlay.props as unknown as LimitAccessOverlayProps
  const answer = (confirmed: boolean) => { close(); onResolve(confirmed) }
  useKeys((input, key) => {
    if (key.return || input === 'y' || input === 'Y') { answer(true); return true }
    if (key.escape || input === 'n' || input === 'N' || (key.ctrl && input === 'c')) { answer(false); return true }
    return false
  }, { layer: 'overlay' })
  const modalWidth = Math.max(44, Math.min(width - 4, 100))
  const lines: Line[] = [...changes.map(change => `- ${change}`), LIMITED_ACCESS_NOTE, ...(stops ? ['The agent stops first; start it again afterwards.'] : [])]
    .flatMap(text => wrap(text, modalWidth - 4)).map(text => [{ text }])
  return (
    <Modal title={`${LIMITED_ACCESS}: ${cleanText(name)}`} width={modalWidth} hints={[{ keys: 'y enter', label: stops ? 'stop + limit access' : 'limit access' }, { keys: 'up down', label: 'scroll' }, { keys: 'n esc', label: 'cancel' }]}>
      <LinesView lines={lines} width={modalWidth - 4} height={Math.min(Math.max(6, height - 8), lines.length + 1)} keyLayer="overlay" />
    </Modal>
  )
}

/** /load of a file that was not reviewed. */
export function ReviewOverlay({ overlay, close, width, height }: OverlayProps) {
  const { filePath, info, notice, onResolve } = overlay.props as unknown as ReviewOverlayProps
  const answer = (choice: { limitAccess: boolean } | null) => { close(); onResolve(choice) }
  return (
    <ReviewModal
      title="Review required"
      filePath={filePath}
      intro="Not reviewed on this daemon yet. Accepting also locks its security-sensitive settings against the agent's own edits, as Studio does."
      info={info}
      notice={notice}
      width={Math.max(44, Math.min(width - 4, 100))}
      height={height}
      onAccept={limitAccess => answer({ limitAccess })}
      onBack={() => answer(null)}
    />
  )
}
