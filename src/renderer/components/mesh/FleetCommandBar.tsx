import { useCompactWebLayout } from '../../hooks/useCompactWebLayout'
import { memo, useCallback, useMemo, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { useFleetStore } from '../../stores/fleet.store'
import { useMeshStore } from '../../stores/mesh.store'
import type { FleetAgentStatus } from '../../../shared/types/ipc.types'
import { groupMembers, isUnder, pathBasename, pathDirname, pathSegments } from './fleet-layout'
import { MOD_KEY } from '../../utils/platform'
import { sendFleetOrders } from '../../utils/queued-delivery'
import { reportFailure, agentNameOf } from '../../stores/failure-notices.store'
import { byRuntime, mapTarget, messageByRuntime, saveFleetKeys, selectMapAgents, selectMapAgentsByPath, stopMapAgent, type MapAgent } from './runtime-fleet'
import { runtimeName, useRuntimesStore } from '../../stores/runtimes.store'
import { apiFor } from '../../utils/runtime-api'
import { agentKey, isRemoteAgentKey, parseAgentKey } from '../../../shared/types/agent-ref'

function MoreItem({
  label,
  hint,
  onClick,
  disabled,
  danger
}: {
  label: string
  hint: string
  onClick: () => void
  disabled?: boolean
  danger?: boolean
}) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      className={`flex items-baseline gap-2 px-3 py-1 text-left whitespace-nowrap hover:bg-neutral-100 dark:hover:bg-neutral-800 disabled:opacity-40 disabled:cursor-not-allowed ${
        danger ? 'text-red-500 dark:text-red-400' : 'text-neutral-700 dark:text-neutral-200'
      }`}
    >
      <span className="text-[11px] font-medium">{label}</span>
      <span className="text-[9px] text-[var(--adf-ui-text-subtle)]">{hint}</span>
    </button>
  )
}

/**
 * One menu row that fans out a flyout of MoreItems on hover — keeps the
 * More ▾ menu one line per verb ("Move ▸", "Steward of ▸") instead of one
 * line per variant. The flyout touches the row (no gap) so the pointer can
 * travel into it without a leave event closing it mid-way.
 */
function MoreSubmenu({
  label,
  hint,
  disabled,
  children
}: {
  label: string
  hint: string
  disabled?: boolean
  children: React.ReactNode
}) {
  const compact = useCompactWebLayout()
  const [open, setOpen] = useState(false)
  return (
    <div
      className="relative"
      onMouseEnter={() => !compact && !disabled && setOpen(true)}
      onMouseLeave={() => !compact && setOpen(false)}
    >
      <button
        disabled={disabled}
        aria-expanded={open}
        onClick={compact ? () => setOpen(!open) : undefined}
        className="w-full flex items-baseline gap-2 px-3 py-1 text-left whitespace-nowrap hover:bg-neutral-100 dark:hover:bg-neutral-800 disabled:opacity-40 disabled:cursor-not-allowed text-neutral-700 dark:text-neutral-200"
      >
        <span className="text-[11px] font-medium">{label}</span>
        <span className="text-[9px] text-[var(--adf-ui-text-subtle)]">{hint}</span>
        <span className="ml-auto pl-2 text-[10px] text-[var(--adf-ui-text-subtle)]">▸</span>
      </button>
      {/* bottom-anchored: the More menu rides the bottom command bar, so
          flyouts grow upward and never clip at the screen edge */}
      {open && (
        <div className="absolute left-full bottom-0 flex flex-col min-w-[188px] py-1 rounded-xl bg-white/95 dark:bg-neutral-900/95 backdrop-blur-sm border border-neutral-200 dark:border-neutral-700 shadow-lg">
          {children}
        </div>
      )}
    </div>
  )
}

/**
 * Batch command bar — appears while agents are selected (marquee, click,
 * or control-group recall). Commands: start offline agents, stop running
 * ones, and message the selected group (delivered into each agent's inbox
 * over the normal mesh rails). No mid-turn pause semantics.
 */
export const FleetCommandBar = memo(function FleetCommandBar({
  onDone,
  onOpenAgent,
  onFlyTo
}: {
  /** Called after a batch command completes so the canvas can refresh */
  onDone: () => void
  /** Open an agent's file + loop panel (single selection) */
  onOpenAgent: (filePath: string) => void
  /** Center the viewport on the selection */
  onFlyTo: (filePaths: string[]) => void
}) {
  const selection = useFleetStore((s) => s.selection)
  const clearSelection = useFleetStore((s) => s.setSelection)
  const setMoveMode = useFleetStore((s) => s.setMoveMode)
  const [busy, setBusy] = useState<'start' | 'stop' | 'message' | 'idle' | 'hibernate' | 'restart' | null>(null)
  // Composer visibility lives in the fleet store so the M hotkey can open it
  const messageOpen = useFleetStore((s) => s.composerOpen)
  const setMessageOpen = useFleetStore((s) => s.setComposerOpen)
  const [message, setMessage] = useState('')
  const [messageResult, setMessageResult] = useState<string | null>(null)
  /** A steward order the agent did not get (or whose turn's end is unknown), shown until dismissed. */
  const [orderNotice, setOrderNotice] = useState<string | null>(null)
  const compact = useCompactWebLayout()
  const [moreOpen, setMoreOpen] = useState(false)
  const [groupNameOpen, setGroupNameOpen] = useState(false)
  const [groupName, setGroupName] = useState('')
  const setNamedGroups = useFleetStore((s) => s.setNamedGroups)
  const stewards = useFleetStore((s) => s.stewards)
  const setStewards = useFleetStore((s) => s.setStewards)
  const markStarting = useFleetStore((s) => s.markStarting)

  // Only the selection's rows, shallow-compared — the bar re-renders when a
  // selected agent's record changes, not on every roster identity churn
  const selected = useMeshStore(
    useShallow((s) => {
      const byPath = selectMapAgentsByPath(s)
      return selection.map((p) => byPath.get(p)).filter((a): a is FleetAgentStatus => !!a)
    })
  )

  const startable = useMemo(() => selected.filter((a) => !a.online), [selected])
  const stoppable = useMemo(() => selected.filter((a) => a.online), [selected])
  const idleTargets = useMemo(() => stoppable.filter((a) => a.state !== 'idle'), [stoppable])
  const hibernateTargets = useMemo(() => stoppable.filter((a) => a.state !== 'hibernate'), [stoppable])

  const runState = useCallback(async (state: 'idle' | 'hibernate') => {
    const targets = state === 'idle' ? idleTargets : hibernateTargets
    if (targets.length === 0 || busy) return
    setBusy(state)
    try {
      // One call per runtime (multi-runtime.md §6.4): a refusal on one is said, the others proceed.
      const groups = byRuntime(targets.map((a) => a.filePath))
      await Promise.all([...groups].map(async ([runtimeId, paths]) => {
        try {
          await apiFor(runtimeId).setFleetAgentState(paths, state)
        } catch (err) {
          if (groups.size > 1) reportFailure(`${runtimeName(runtimeId)}: ${paths.length} agents not set to ${state}`, err)
        }
      }))
    } catch { /* poll reflects the outcome */ } finally {
      setBusy(null)
      onDone()
    }
  }, [idleTargets, hibernateTargets, busy, onDone])

  const runMore = useCallback(async () => {
    const online = stoppable.map((a) => a.filePath)
    if (online.length === 0 || busy) return
    setBusy('restart')
    setMoreOpen(false)
    try {
      // Restart: stop then start, sequentially per agent
      markStarting(online)
      for (const filePath of online) {
        try {
          const target = mapTarget(filePath)
          await target.api.stopBackgroundAgent(target.filePath)
          await target.api.startBackgroundAgent(target.filePath)
        } catch { /* per-agent failure shouldn't stop the batch */ }
      }
    } catch { /* poll reflects the outcome */ } finally {
      setBusy(null)
      onDone()
    }
  }, [stoppable, busy, onDone, markStarting])

  // Steward — one agent per directory whose status speaks for the group.
  // Exact-DID designation: DIDs rarely rotate, and when one does the user
  // just reappoints (no history cascade here by design). An agent can lead
  // any level of its ancestor chain — its own folder, a parent, or the
  // tracked root — so nested fleets get a voice at every layer.
  const single = selection.length === 1 ? selected[0] : null
  const stewardDirs = useMemo(() => {
    if (!single) return []
    // Another runtime's agent: its own folders, under the map's keys (multi-runtime.md §6.4).
    const remote = isRemoteAgentKey(single.filePath) ? parseAgentKey(single.filePath) : null
    const keyed = (dirs: { dir: string; label: string }[]) => remote ? dirs.map((x) => ({ ...x, dir: agentKey({ runtimeId: remote.runtimeId, filePath: x.dir }) })) : dirs
    const root = remote ? (single as MapAgent).sourceRoot : single.trackedDirRoot
    const rootName = root ? pathBasename(root) : ''
    let dir = pathDirname(remote ? remote.filePath : single.filePath)
    const dirs: { dir: string; label: string }[] = []
    while (dir) {
      const inRoot = !!root && (dir === root || isUnder(dir, root))
      const label = !inRoot
        ? pathBasename(dir)
        : dir === root ? rootName : `${rootName}/${pathSegments(dir.slice(root.length + 1)).join('/')}`
      dirs.push({ dir, label })
      if (!inRoot || dir === root) break
      dir = pathDirname(dir)
    }
    return keyed(dirs)
  }, [single])

  const appointSteward = useCallback(async (dir: string, appoint: boolean) => {
    if (!single?.did) return
    setMoreOpen(false)
    const next = { ...stewards }
    if (appoint) next[dir] = single.did
    else delete next[dir]
    setStewards(next)
    try {
      await saveFleetKeys({ stewards: next }, useRuntimesStore.getState().runtimes)
    } catch { /* store already updated; settings retry on next save */ }

    // Charge the agent with its new duty (or relieve it) — delivered over the
    // same rails as any owner message, so a running steward starts summarizing
    // immediately and an offline one finds its orders on next start.
    const label = pathBasename(isRemoteAgentKey(dir) ? parseAgentKey(dir).filePath : dir)
    // Event-handler read — no need to subscribe to the whole roster for this
    const members = groupMembers(selectMapAgents(useMeshStore.getState()), dir)
      .filter((a) => a.filePath !== single.filePath)
      .map((a) => a.handle)
      .filter(Boolean)
    const roster = members.length > 0 ? members.join(', ') : '(no other members yet)'
    const charge = appoint
      ? `You have been appointed steward of the "${label}" group. Your status line now speaks for the whole group on the command map, so keep it describing what the GROUP is working on — not just you.

Standing duty — set this up now:
1. Call agent_discover and read the live "status" line of each member of your group. Current members by handle: ${roster}.
2. Distill those into one short summary of what the group is currently working on and write it with sys_set_meta (key "status").
3. Keep it fresh: schedule a recurring timer with sys_set_timer — schedule type "interval", every_ms 45000, scope "agent", payload telling your future self to re-run agent_discover and refresh the group summary. If sys_set_timer is not in your toolset, refresh the summary at the start of every turn instead.

If you are later relieved of stewardship, delete that timer and return your status line to your own work.`
      : `You have been relieved as steward of the "${label}" group. Delete your recurring group-summary timer (sys_list_timers, then sys_delete_timer) and return your status line (sys_set_meta, key "status") to describing your own work.`
    try {
      // Orders ride the normal chat rails (a real user turn — same triggers
      // as typing in the chat panel: recovers error state,
      // interrupts a busy turn) so the agent acts on them immediately.
      // Offline agents get started first so an executor exists. The runtime
      // itself decides that this direct user message wakes hibernation.
      if (!single.online) {
        markStarting([single.filePath])
        const target = mapTarget(single.filePath)
        await target.api.startBackgroundAgent(target.filePath)
      }
      // Not awaited: invokeAgent resolves only when the LLM turn completes.
      // A refused order is said here; the appointment itself is persisted.
      sendFleetOrders(single.filePath, single.handle || pathBasename(single.filePath), charge, setOrderNotice)
    } catch (err) {
      setOrderNotice(`Orders not sent to ${single.handle || pathBasename(single.filePath)}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }, [single, stewards, setStewards, markStarting])

  const saveGroup = useCallback(async () => {
    const name = groupName.trim()
    if (!name || selection.length === 0) return
    try {
      const runtimes = useRuntimesStore.getState().runtimes
      if (runtimes.length > 1) {
        // Members of every runtime: each runtime's are kept under its own key (multi-runtime.md §7.4).
        const groups = { ...useFleetStore.getState().namedGroups, [name]: selection }
        await saveFleetKeys({ groups }, runtimes)
        setNamedGroups(groups)
        setGroupName('')
        setGroupNameOpen(false)
        return
      }
      const settings = await window.adfApi.getSettings()
      const groups = {
        ...((settings as unknown as { fleetGroups?: Record<string, string[]> }).fleetGroups ?? {}),
        [name]: selection
      }
      await window.adfApi.setSettings({ fleetGroups: groups })
      setNamedGroups(groups)
      setGroupName('')
      setGroupNameOpen(false)
    } catch { /* leave the input open on failure */ }
  }, [groupName, selection, setNamedGroups])

  const runBatch = useCallback(async (kind: 'start' | 'stop') => {
    const targets = kind === 'start' ? startable : stoppable
    if (targets.length === 0 || busy) return
    setBusy(kind)
    if (kind === 'start') markStarting(targets.map((a) => a.filePath))
    // A failure does not stop the batch; the failures are shown once at its end.
    const failures: Array<{ name: string; reason: unknown }> = []
    try {
      for (const agent of targets) {
        const name = agent.handle || agentNameOf(agent.filePath)
        try {
          if (kind === 'start') {
            const target = mapTarget(agent.filePath)
            const result = await target.api.startBackgroundAgent(target.filePath)
            if (!result?.success) failures.push({ name, reason: result?.error })
          } else {
            await stopMapAgent(agent.filePath)
          }
        } catch (err) {
          failures.push({ name, reason: err })
        }
      }
    } finally {
      const verb = kind === 'start' ? 'start' : 'stop'
      if (failures.length === 1) reportFailure(`${failures[0].name} did not ${verb}`, failures[0].reason)
      else if (failures.length > 1) reportFailure(`${failures.length} agents did not ${verb}: ${failures.map((f) => f.name).join(', ')}`)
      setBusy(null)
      onDone()
    }
  }, [startable, stoppable, busy, onDone, markStarting])

  const sendMessage = useCallback(async () => {
    const content = message.trim()
    if (!content || busy) return
    setBusy('message')
    setMessageResult(null)
    // A message summons offline agents — show their boot animation now
    const offline = selected.filter((a) => !a.online).map((a) => a.filePath)
    if (offline.length > 0) markStarting(offline)
    try {
      const result = await messageByRuntime(selection, content)
      const failedNote = result.failed.length > 0 ? ` · ${result.failed.length} failed` : ''
      setMessageResult(`Sent to ${result.delivered.length}${failedNote}`)
      setMessage('')
      setTimeout(() => { setMessageResult(null); setMessageOpen(false) }, 2500)
    } catch {
      setMessageResult('Send failed')
    } finally {
      setBusy(null)
      onDone()
    }
  }, [selection, selected, message, busy, onDone, markStarting])

  if (selection.length === 0) return null

  return (
    <div data-fleet-commands={compact || undefined} className="absolute bottom-6 left-1/2 -translate-x-1/2 z-[35] flex flex-col items-center gap-1.5">
      {orderNotice && (
        <div role="alert" className="flex items-center gap-1.5 px-2.5 py-1 rounded-2xl bg-white/95 dark:bg-neutral-900/95 border border-red-300 dark:border-red-800 shadow-lg max-w-[420px] text-[11px] text-red-600 dark:text-red-400">
          <span className="flex-1">{orderNotice}</span>
          <button type="button" onClick={() => setOrderNotice(null)} className="text-[var(--adf-ui-text-subtle)] hover:text-neutral-700 dark:hover:text-neutral-200" aria-label="Dismiss">&times;</button>
        </div>
      )}
      {/* Group-name composer */}
      {groupNameOpen && (
        <div className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-2xl bg-white/95 dark:bg-neutral-900/95 backdrop-blur-sm border border-neutral-200 dark:border-neutral-700 shadow-lg w-[300px]">
          <input
            autoFocus
            type="text"
            value={groupName}
            onChange={(e) => setGroupName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') saveGroup()
              if (e.key === 'Escape') { e.stopPropagation(); setGroupNameOpen(false) }
            }}
            placeholder={`Name this group of ${selection.length}…`}
            className="flex-1 px-2 py-1 text-[12px] bg-transparent focus:outline-none text-neutral-700 dark:text-neutral-200 placeholder:text-[var(--adf-ui-text-subtle)]"
          />
          <button
            onClick={saveGroup}
            disabled={!groupName.trim()}
            className="px-2.5 py-1 text-[11px] rounded-full bg-neutral-700 dark:bg-neutral-200 text-white dark:text-neutral-900 disabled:opacity-40"
          >
            Save
          </button>
        </div>
      )}

      {/* Message composer — expands above the bar, grows with long messages */}
      {messageOpen && (
        <div className="flex items-end gap-1.5 px-2.5 py-1.5 rounded-2xl bg-white/95 dark:bg-neutral-900/95 backdrop-blur-sm border border-neutral-200 dark:border-neutral-700 shadow-lg w-[420px]">
          <textarea
            autoFocus
            value={message}
            rows={Math.min(4, Math.max(1, message.split('\n').length, Math.ceil(message.length / 52)))}
            onChange={(e) => setMessage(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && (!compact || e.metaKey || e.ctrlKey)) { e.preventDefault(); sendMessage() }
              if (e.key === 'Escape') { e.stopPropagation(); setMessageOpen(false) }
            }}
            placeholder={`Message ${selection.length} agent${selection.length !== 1 ? 's' : ''}…`}
            className="flex-1 px-2 py-1 text-[12px] bg-transparent focus:outline-none resize-none text-neutral-700 dark:text-neutral-200 placeholder:text-[var(--adf-ui-text-subtle)]"
          />
          {messageResult ? (
            <span className="text-[10px] text-green-600 dark:text-green-400 whitespace-nowrap px-1">{messageResult}</span>
          ) : (
            <button
              onClick={sendMessage}
              disabled={!message.trim() || busy !== null}
              className="px-2.5 py-1 text-[11px] rounded-full bg-violet-500 text-white hover:bg-violet-600 disabled:opacity-40"
            >
              {busy === 'message' ? 'Sending…' : 'Send'}
            </button>
          )}
        </div>
      )}

      <div data-command-strip={compact || undefined} data-expanded={compact ? moreOpen : undefined} className="flex flex-nowrap items-center gap-2 px-3 py-1.5 rounded-full bg-white/90 dark:bg-neutral-900/90 backdrop-blur-sm border border-neutral-200 dark:border-neutral-700 shadow-lg">
      <span className="text-[11px] font-medium text-neutral-600 dark:text-neutral-300 select-none whitespace-nowrap">
        {selection.length} selected
      </span>
      <span className="w-px h-4 bg-neutral-200 dark:bg-neutral-700" />
      {/* Stable layout: every command keeps its spot; the inapplicable ones
          disable with a why, so muscle memory always lands on the same pill */}
      <button
        data-primary={compact || undefined}
        onClick={() => onOpenAgent(selection[0])}
        disabled={selection.length !== 1}
        className="px-2.5 py-0.5 text-[11px] rounded-full whitespace-nowrap bg-blue-500 text-white hover:bg-blue-600 disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-blue-500"
        title={selection.length === 1 ? "Open this agent's file and loop panel" : 'Select a single agent'}
      >
        Open
      </button>
      <button
        onClick={() => useFleetStore.getState().setAgentReadout(selection[0])}
        disabled={selection.length !== 1}
        className="px-2.5 py-0.5 text-[11px] rounded-full whitespace-nowrap bg-neutral-100 dark:bg-neutral-800 text-neutral-600 dark:text-neutral-300 hover:bg-neutral-200 dark:hover:bg-neutral-700 disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-neutral-100 dark:disabled:hover:bg-neutral-800"
        title={selection.length === 1 ? 'Full agent readout (I)' : 'Select a single agent'}
      >
        Details
      </button>
      <button
        onClick={() => onFlyTo(selection)}
        className="px-2.5 py-0.5 text-[11px] rounded-full whitespace-nowrap bg-neutral-100 dark:bg-neutral-800 text-neutral-600 dark:text-neutral-300 hover:bg-neutral-200 dark:hover:bg-neutral-700"
        title="Center the map on the selection"
      >
        Center
      </button>
      <button
        onClick={() => runBatch('start')}
        disabled={startable.length === 0 || busy !== null}
        className="px-2.5 py-0.5 text-[11px] rounded-full whitespace-nowrap bg-green-500 text-white hover:bg-green-600 disabled:opacity-40 disabled:cursor-not-allowed"
      >
        {busy === 'start' ? 'Starting…' : `Start${startable.length > 0 ? ` ${startable.length}` : ''}`}
      </button>
      <button
        onClick={() => runState('idle')}
        disabled={idleTargets.length === 0 || busy !== null}
        className="px-2.5 py-0.5 text-[11px] rounded-full whitespace-nowrap bg-neutral-100 dark:bg-neutral-800 text-neutral-700 dark:text-neutral-200 hover:bg-neutral-200 dark:hover:bg-neutral-700 disabled:opacity-40 disabled:cursor-not-allowed"
        title="End the current turn and remain ready for configured triggers"
      >
        {busy === 'idle' ? 'Idling…' : `Idle${idleTargets.length > 0 ? ` ${idleTargets.length}` : ''}`}
      </button>
      <button
        onClick={() => runState('hibernate')}
        disabled={hibernateTargets.length === 0 || busy !== null}
        className="px-2.5 py-0.5 text-[11px] rounded-full whitespace-nowrap bg-purple-100 dark:bg-purple-900/40 text-purple-700 dark:text-purple-300 hover:bg-purple-200 dark:hover:bg-purple-900/60 disabled:opacity-40 disabled:cursor-not-allowed"
        title="End the current turn and enter hibernation"
      >
        {busy === 'hibernate' ? 'Hibernating…' : `Hibernate${hibernateTargets.length > 0 ? ` ${hibernateTargets.length}` : ''}`}
      </button>
      <button
        onClick={() => runBatch('stop')}
        disabled={stoppable.length === 0 || busy !== null}
        className="px-2.5 py-0.5 text-[11px] rounded-full whitespace-nowrap bg-red-500 text-white hover:bg-red-600 disabled:opacity-40 disabled:cursor-not-allowed"
        title="Stop the executor. Only a manual start can bring it back."
      >
        {busy === 'stop' ? 'Stopping…' : `Off${stoppable.length > 0 ? ` ${stoppable.length}` : ''}`}
      </button>
      <button
        data-primary={compact || undefined}
        onClick={() => setMessageOpen(!messageOpen)}
        className={`px-2.5 py-0.5 text-[11px] rounded-full whitespace-nowrap ${
          messageOpen
            ? 'bg-violet-500 text-white'
            : 'bg-violet-100 dark:bg-violet-900/40 text-violet-600 dark:text-violet-300 hover:bg-violet-200 dark:hover:bg-violet-900/60'
        }`}
      >
        Message
      </button>
      <div className="relative">
        <button
          aria-expanded={moreOpen}
          onClick={() => setMoreOpen((v) => !v)}
          className={`px-2 py-0.5 text-[11px] rounded-full whitespace-nowrap ${
            moreOpen
              ? 'bg-neutral-300 dark:bg-neutral-600 text-neutral-800 dark:text-neutral-100'
              : 'bg-neutral-100 dark:bg-neutral-800 text-neutral-600 dark:text-neutral-300 hover:bg-neutral-200 dark:hover:bg-neutral-700'
          }`}
        >
          More ▾
        </button>
        {moreOpen && (
          <div className="absolute bottom-full mb-1.5 left-1/2 -translate-x-1/2 flex flex-col min-w-[168px] py-1 rounded-xl bg-white/95 dark:bg-neutral-900/95 backdrop-blur-sm border border-neutral-200 dark:border-neutral-700 shadow-lg">
            <MoreItem
              label="Restart"
              hint="stop, then start"
              disabled={stoppable.length === 0 || busy !== null}
              onClick={runMore}
            />
            <div className="my-1 h-px bg-neutral-100 dark:bg-neutral-800" />
            {stewardDirs.length > 0 ? (
              <MoreSubmenu label="Steward of" hint="its status line is the folder's status" disabled={!single?.did}>
                {stewardDirs.map(({ dir, label }) => {
                  const mine = !!single?.did && stewards[dir] === single.did
                  return (
                    <MoreItem
                      key={dir}
                      label={mine ? `✓ ${label}` : label}
                      hint={mine ? 'remove' : 'appoint'}
                      disabled={!single?.did}
                      onClick={() => appointSteward(dir, !mine)}
                    />
                  )
                })}
              </MoreSubmenu>
            ) : (
              <MoreItem label="Appoint steward" hint="select a single agent" disabled onClick={() => {}} />
            )}
            <MoreItem
              label="Save as group…"
              hint="saved, listed in the top bar"
              disabled={selection.length === 0}
              onClick={() => { setMoreOpen(false); setGroupNameOpen(true) }}
            />
            <div className="my-1 h-px bg-neutral-100 dark:bg-neutral-800" />
            {/* Click-to-place moves — same ghost + rules as dragging, for
                when dragging is awkward (deep zoom, trackpads, precision) */}
            <MoreSubmenu label="Move" hint="click a hex to place · Esc cancels" disabled={selection.length === 0}>
              <MoreItem
                label="Agents…"
                hint="the selected tiles"
                onClick={() => { setMoreOpen(false); setMoveMode({ kind: 'agents' }) }}
              />
              <MoreItem
                label="Group…"
                hint="the first selected agent's folder"
                onClick={() => { setMoreOpen(false); setMoveMode({ kind: 'district' }) }}
              />
              <MoreItem
                label="Territory…"
                hint="its whole tracked root"
                onClick={() => { setMoreOpen(false); setMoveMode({ kind: 'territory' }) }}
              />
            </MoreSubmenu>
            <MoreItem
              label="Reset layout"
              hint="clear all manual positions"
              onClick={() => {
                setMoreOpen(false)
                if (!window.confirm('Reset the layout? All manual positions are cleared.')) return
                // Blank placement = first-run semantics: the world shelf-packs
                // fresh and the new (automatic) geography freezes again.
                useFleetStore.getState().setPlacement({ regionOrigins: {}, cellPins: {}, districtAnchors: {}, stationPins: {} })
              }}
            />
          </div>
        )}
      </div>
      <span className="w-px h-4 bg-neutral-200 dark:bg-neutral-700" />
      <span
        className="text-[10px] text-[var(--adf-ui-text-subtle)] select-none hidden xl:flex items-center gap-1 whitespace-nowrap"
        title={`M message · G start · ⇧S off · Space jump to selection · A select all running · ${MOD_KEY}1-9 assign group · 1-9 recall · arrows pan`}
      >
        <kbd className="px-1 rounded border border-neutral-300 dark:border-neutral-700">M</kbd> msg ·
        <kbd className="px-1 rounded border border-neutral-300 dark:border-neutral-700">G</kbd> start ·
        <kbd className="px-1 rounded border border-neutral-300 dark:border-neutral-700">{MOD_KEY}1-9</kbd> assign
      </span>
      <button
        data-primary={compact || undefined}
        onClick={() => clearSelection([])}
        className="px-2 py-0.5 text-[11px] rounded-full whitespace-nowrap text-neutral-500 dark:text-neutral-400 hover:bg-neutral-100 dark:hover:bg-neutral-800"
      >
        Clear
      </button>
      </div>
    </div>
  )
})
