import { Box, Text } from 'ink'
import { useTheme, stateColor } from './theme'
import { useShell } from './shell-context'
import { useStore, useTuiSelector } from '../state/store'
import { useActiveView, useFocus, useLoop, useSelectedAgent, useSelectedLoop, useSelectedTracked } from '../state/hooks'
import { isBusyState } from '../state/reducer'
import { modelInUse } from '../state/model'
import { createScope } from '../commands/registry'
import { Spinner } from '../ui/Spinner'
import { KeyHints, type KeyHintSpec } from '../ui/KeyHint'
import { displayWidth, formatCount, truncate } from '../ui/text'
import { MAIN_LOOP } from '../api/types'

/** Less is more: a view's few primary keys, then these two. Everything else is in /help (? or Ctrl+K). */
export const GLOBAL_HINTS: KeyHintSpec[] = [
  { keys: 'tab', label: 'focus' },
  { keys: 'ctrl+k', label: 'palette' },
]

/** At most this many of a view's own hints show in the bar. */
export const MAX_VIEW_HINTS = 5

/**
 * How to reach the other views from a prompt. Alt+digit needs a terminal that
 * sends Option as Meta, which stock macOS terminals do not: there it is Esc
 * (the tab bar) then a digit.
 */
export function viewsHint(platform: NodeJS.Platform = process.platform): KeyHintSpec {
  return platform === 'darwin' ? { keys: 'esc', label: '1-6 views' } : { keys: 'alt+1-6', label: 'views' }
}

/** While the header tab bar has focus (Esc). */
export const TAB_BAR_HINTS: KeyHintSpec[] = [
  { keys: 'left right', label: 'view' },
  { keys: 'enter', label: 'open' },
  { keys: '1-6', label: 'jump' },
  { keys: 'w', label: 'web server' },
]

/** Bottom bar: agent › loop, live state, model, token tally, then key hints. */
export function StatusBar({ width }: { width: number }) {
  const theme = useTheme()
  const store = useStore()
  const { views, exit } = useShell()
  const activeView = useActiveView()
  const focus = useFocus()
  const agent = useSelectedAgent()
  const stopped = useSelectedTracked()
  const stoppedState = stopped?.agent.status === 'needs_review' ? 'needs review' : 'stopped'
  const loopName = useSelectedLoop()
  const loop = useLoop(agent?.summary.id, loopName)
  // Views derive their hints from their own viewState (tab, pane): re-render on it.
  useTuiSelector(s => s.viewState[s.activeView])

  const view = views.find(v => v.id === activeView)
  const viewHints = typeof view?.keyHints === 'function' ? view.keyHints(createScope(store, exit)) : view?.keyHints ?? []

  const state = loopName === MAIN_LOOP
    ? agent?.executorState ?? agent?.status?.runtimeState
    : !loop?.info.enabled ? 'off' : loop?.executorState ?? loop?.info.status
  const busy = isBusyState(state) || state === 'running'
  const model = modelInUse(agent, loopName)?.model_id ?? agent?.lastModel
  const tokens = agent ? agent.tokens.input + agent.tokens.output : 0

  // The left side gets at most ~45% of the bar; the model and token tally are
  // left out rather than cut to a meaningless "m…".
  const name = agent ? agent.summary.handle || agent.summary.name : ''
  const budget = Math.max(24, Math.floor(width * 0.45))
  const baseWidth = displayWidth(` ${name} ${theme.glyph.pointer} ${theme.glyph.loop} ${loopName}  ${theme.glyph.dot} ${state ?? '…'}`)
  const modelRoom = Math.min(24, budget - baseWidth - 2)
  const modelText = model && modelRoom >= 8 ? truncate(model, modelRoom) : ''
  const tokenText = agent && tokens > 0 ? `${formatCount(agent.tokens.input)}${theme.glyph.arrow}${formatCount(agent.tokens.output)} tok` : ''
  const showTokens = !!tokenText && baseWidth + (modelText ? 2 + displayWidth(modelText) : 0) + 2 + displayWidth(tokenText) <= budget
  const leftWidth = agent
    ? Math.min(budget, baseWidth + (modelText ? 2 + displayWidth(modelText) : 0) + (showTokens ? 2 + displayWidth(tokenText) : 0))
    : stopped ? Math.min(budget, displayWidth(` ${stopped.agent.name}  ${theme.glyph.ring} ${stoppedState}`)) : 18

  const left = !agent && stopped ? (
    <Text wrap="truncate-end">
      <Text bold color={theme.color.muted}> {stopped.agent.name}</Text>
      <Text color={theme.color.dim}>  {theme.glyph.ring} {stoppedState}</Text>
    </Text>
  ) : agent ? (
    <Text wrap="truncate-end">
      <Text bold color={theme.color.text}> {name}</Text>
      <Text color={theme.color.dim}> {theme.glyph.pointer} </Text>
      <Text color={loopName === MAIN_LOOP ? theme.color.accent : theme.color.loop}>{theme.glyph.loop} {loopName}</Text>
      <Text>  </Text>
      {busy ? <Spinner label={state} color={theme.color.live} /> : <Text color={stateColor(theme, state)}>{theme.glyph.dot} {state ?? '…'}</Text>}
      {modelText ? <Text color={theme.color.muted}>  {modelText}</Text> : null}
      {showTokens ? <Text color={theme.color.dim}>  {tokenText}</Text> : null}
    </Text>
  ) : (
    <Text color={theme.color.muted}> no agent selected</Text>
  )

  const hints = focus === 'tabs'
    ? [...TAB_BAR_HINTS, ...GLOBAL_HINTS.filter(h => h.keys !== 'tab')]
    : [...viewHints.slice(0, MAX_VIEW_HINTS), ...GLOBAL_HINTS]
  return (
    <Box width={width} height={1} justifyContent="space-between" backgroundColor={theme.color.surface}>
      <Box flexShrink={0} width={leftWidth}>{left}</Box>
      <Box flexShrink={1} marginLeft={2}><KeyHints hints={hints} /></Box>
    </Box>
  )
}
