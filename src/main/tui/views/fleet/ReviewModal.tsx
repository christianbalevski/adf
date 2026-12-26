// The review of one agent file: what it can do here, which of its code is
// authorized, and limited access, on for an agent of someone else. Shown by
// the folder dialog and by /load.

import { useEffect, useState } from 'react'
import { Text } from 'ink'
import { useTheme } from '../../app/theme'
import { keyLabel, useKeys } from '../../app/keys'
import type { KeyHintSpec } from '../../ui/KeyHint'
import { Modal } from '../../ui/Modal'
import type { ReviewInfo } from '../../api/types'
import type { OverlayProps } from '../types'
import { cjs } from '../../interop'
import * as limitedAccessNs from '../../../../shared/utils/limited-access'
import * as reviewLinesNs from '../../../../shared/utils/review-lines'
import * as reviewTextNs from '../../../../shared/utils/review-text'
import { wrap } from '../../templates/model'
import { LinesView } from '../inspect/LinesView'
import type { Line } from '../inspect/format'
import type { LimitAccessOverlayProps, ReviewOverlayProps } from './review'

const { authorizedCodeCount, authorizedCodeText, LIMITED_ACCESS, limitedAccessChoice, NOTHING_TO_LIMIT, OLDER_RUNTIME_TEXT, TERMINAL_LIMITED_ACCESS_NOTE } = cjs(limitedAccessNs)
const { limitedAccessLines, reviewLines } = cjs(reviewLinesNs)
const { cleanText } = cjs(reviewTextNs)

/** Rows of a text in a dialog, and of its hints when they wrap. */
const rowsOf = (text: string, width: number): number => wrap(text, width).length
const hintRows = (hints: KeyHintSpec[], width: number): number =>
  rowsOf(hints.map(h => `${h.keys.split(' ').map(keyLabel).join('/')} ${h.label}`).join(' · '), width)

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
  const [allFiles, setAllFiles] = useState(false)
  const moreFiles = info ? (authorizedCodeText(info.summary.authorizedFiles)?.more ?? 0) > 0 : false
  // Another file, or the file as it is now: its own preselection.
  useEffect(() => { setLimited(choice?.preselected ?? false) }, [info])

  useKeys((input, key) => {
    if (busy) return true
    if (key.escape || input === 'n' || input === 'N' || (key.ctrl && input === 'c')) { onBack(); return true }
    if ((key.return || input === 'y' || input === 'Y') && info) { onAccept(!!choice && limited); return true }
    if (input === 'l' && choice) { setLimited(!limited); return true }
    if (input === 'a' && moreFiles) { setAllFiles(!allFiles); return true }
    return false
  }, { layer: 'overlay' })

  const inner = width - 4
  const text = (value: string, tone: Line[number]['tone'], indent = '  '): Line[] => wrap(value, inner - indent.length).map(line => [{ text: `${indent}${line}`, tone }])
  const list: Line[] = info
    ? [
        ...reviewLines(info, allFiles).flatMap((line, i) => text(line, i === 0 ? 'text' : line.startsWith('Authorized code:') ? 'warn' : 'muted', i === 0 ? '' : '  ')),
        ...(limited ? limitedAccessLines(info).flatMap((line, i) => text(line, i === 0 ? 'text' : 'muted', i === 0 ? '' : '  ')) : []),
      ]
    : []
  const hints: KeyHintSpec[] = error ? [{ keys: 'esc', label: 'back' }] : [
    { keys: 'y enter', label: 'accept + load' },
    { keys: 'n esc', label: 'back' },
    ...(choice ? [{ keys: 'l', label: `turn limited access ${limited ? 'off' : 'on'}` }] : []),
    ...(moreFiles ? [{ keys: 'a', label: allFiles ? 'fewer files' : 'all files' }] : []),
    { keys: 'up down', label: 'scroll' },
  ]
  // Always on screen, whatever the list shows: accepting decides about both.
  const count = info ? authorizedCodeCount(info.summary.authorizedFiles) : null
  const status = choice ? [`${LIMITED_ACCESS}: ${limited ? 'on' : 'off'}`, ...(count ? [count] : [])].join(' · ') : info ? OLDER_RUNTIME_TEXT : ''
  // Border 2, title and its gap 2, path 1, gap and hints; the list gets the rest.
  const free = height - 6 - hintRows(hints, inner) - (status ? rowsOf(status, inner) : 0) - (busy ? 1 : 0)
  // In a short terminal the notice is the start of the list.
  const noticeRows = notice ? rowsOf(notice, inner) : 0
  const inList = !!info && noticeRows > 0 && free - noticeRows < 3
  const lines: Line[] = inList ? [...text(notice!, 'warn', ''), ...list] : list
  const room = inList ? free : free - noticeRows
  const introRows = rowsOf(intro, inner) + 1
  const roomy = room - introRows >= 6
  return (
    <Modal title={title} width={width} wrapHints hints={hints}>
      <Text color={theme.color.muted} wrap="truncate-middle">{cleanText(filePath)}</Text>
      {roomy ? <Text color={theme.color.muted} wrap="wrap">{intro}</Text> : null}
      {notice && !inList ? <Text color={theme.color.warn} wrap="wrap">{notice}</Text> : null}
      {status ? <Text color={limited ? theme.color.success : theme.color.warn} wrap="wrap">{status}</Text> : null}
      {roomy ? <Text> </Text> : null}
      {error
        ? <Text color={theme.color.error} wrap="wrap">Could not read it: {error}</Text>
        : info
          ? <LinesView lines={lines} width={inner} height={Math.min(Math.max(2, roomy ? room - introRows : room), lines.length + 1)} keyLayer="overlay" active={!busy} />
          : <Text color={theme.color.muted}>Reading it…</Text>}
      {busy ? <Text color={theme.color.muted}>{busy}</Text> : null}
    </Modal>
  )
}

/** What limited access changes on an accepted agent, before it does; or that nothing is left, and what remains. */
export function LimitAccessOverlay({ overlay, close, width, height }: OverlayProps) {
  const { name, changes, remaining, stops, onResolve } = overlay.props as unknown as LimitAccessOverlayProps
  const answer = (confirmed: boolean) => { close(); onResolve(confirmed) }
  const some = changes.length > 0
  useKeys((input, key) => {
    if (key.return || input === 'y' || input === 'Y') { answer(some); return true }
    if (key.escape || input === 'n' || input === 'N' || (key.ctrl && input === 'c')) { answer(false); return true }
    return false
  }, { layer: 'overlay' })
  const modalWidth = Math.max(44, Math.min(width - 4, 100))
  const lines: Line[] = [...(some ? changes.map(change => `- ${change}`) : [NOTHING_TO_LIMIT]), ...remaining, ...(some ? [TERMINAL_LIMITED_ACCESS_NOTE] : []), ...(some && stops ? ['The agent stops first; start it again afterwards.'] : [])]
    .flatMap(text => wrap(text, modalWidth - 4)).map(text => [{ text }])
  const hints: KeyHintSpec[] = [
    ...(some ? [{ keys: 'y enter', label: stops ? 'stop + limit access' : 'limit access' }] : []),
    { keys: 'n esc', label: some ? 'cancel' : 'close' },
    { keys: 'up down', label: 'scroll' },
  ]
  // Border 2, title and its gap 2, gap and hints.
  const room = height - 5 - hintRows(hints, modalWidth - 4)
  return (
    <Modal title={`${LIMITED_ACCESS}: ${cleanText(name)}`} width={modalWidth} wrapHints hints={hints}>
      <LinesView lines={lines} width={modalWidth - 4} height={Math.min(Math.max(2, room), lines.length + 1)} keyLayer="overlay" />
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
