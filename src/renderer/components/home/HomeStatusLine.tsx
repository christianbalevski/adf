import { useMemo, useState } from 'react'
import { useCompactNavigationStore } from '../../stores/compact-navigation.store'
import { useCompactWebLayout } from '../../hooks/useCompactWebLayout'
import { useAppStore } from '../../stores/app.store'
import { useAgentStore } from '../../stores/agent.store'
import { openAgentKey, useOpenAgentKey } from '../../utils/runtime-api'
import { useBackgroundAgentsStore } from '../../stores/background-agents.store'
import { useTrackedDirsStore } from '../../stores/tracked-dirs.store'
import { useAdfFile } from '../../hooks/useAdfFile'
import { useDocumentStore } from '../../stores/document.store'
import { agentNameOf, reportFailure } from '../../stores/failure-notices.store'
import { collectRunningAgents, type RunningAgentRow } from '../../utils/running-agents'
import { formatTokenCount as formatTokens } from '../../utils/token-estimate'
import type { DashboardData } from './useDashboardData'
import { HostBindingsWaiting } from '../common/HostBindings'
import { McpAccessWaiting } from '../mcp/McpAccess'

type Detail = 'running' | 'failing'

/**
 * The dashboard, reduced to one line, with every fact one click from what
 * it counts: agents opens the fleet map, running and failing unfold a list
 * with Stop on each row, tokens opens Settings → General (usage), a failing
 * provider opens Settings → Providers. Hidden until the first agent exists;
 * there is nothing to count before.
 */
export function HomeStatusLine({ data }: { data: DashboardData }) {
  const compact = useCompactWebLayout()
  const openPath = useDocumentStore(s => s.filePath)
  const setShowHome = useAppStore(s => s.setShowHome)
  const { quick, providerTests, agentStats, loading } = data
  const openSettingsAt = useAppStore((s) => s.openSettingsAt)
  const setShowMeshGraph = useAppStore((s) => s.setShowMeshGraph)
  const backgroundAgents = useBackgroundAgentsStore((s) => s.agents)
  const filesByDir = useTrackedDirsStore((s) => s.filesByDir)
  const directories = useTrackedDirsStore((s) => s.directories)
  // The open agent's key: this window's agents are keyed by path, another runtime's open agent is none of them.
  const filePath = useOpenAgentKey()
  const foregroundState = useAgentStore((s) => s.state)
  const [detail, setDetail] = useState<Detail | null>(null)

  // Use the same tracked rows for the counts and their detail views.
  // The foreground state supersedes any stale background entry.
  const { runningRows, failingRows } = useMemo(() => {
    const byPath = new Map(backgroundAgents.map(a => [a.filePath, a.state]))
    const active = (state?: string) => !!state && state !== 'off' && state !== 'not_participating'
    const rows = collectRunningAgents({
      directories,
      filesByDir,
      currentFilePath: filePath,
      foregroundRunning: active(foregroundState),
      isBackgroundRunning: fp => active(byPath.get(fp)),
    })
    const runningRows: RunningAgentRow[] = []
    const failingRows: RunningAgentRow[] = []
    for (const row of rows) {
      const path = row.file.filePath
      const state = path === filePath ? foregroundState : byPath.get(path)
      if (state === 'error') failingRows.push(row)
      else runningRows.push(row)
    }
    return { runningRows, failingRows }
  }, [backgroundAgents, directories, filesByDir, filePath, foregroundState])
  const running = runningRows.length
  const failing = failingRows.length

  const back = openPath && (
    <button type="button" className="max-w-full truncate rounded-md px-2 py-1 text-[13px] text-[var(--adf-ui-accent)] hover:bg-[var(--adf-ui-surface-hover)]"
      onClick={() => setShowHome(false)}>
      Back to {agentNameOf(openPath)}
    </button>
  )
  const total = agentStats?.total ?? 0
  if (!total) return back && <div data-home-stats={compact || undefined} className="flex justify-end">{back}</div>
  const todayTokens = quick ? quick.tokens.today.input + quick.tokens.today.output : 0
  const failedProviders = providerTests?.failed ?? 0
  const offlineProviders = providerTests?.offline ?? 0
  const toggle = (d: Detail) => setDetail((cur) => (cur === d ? null : d))

  return (
    <div>
      <div data-home-stats={compact || undefined} className="flex flex-wrap items-center gap-x-1 gap-y-1 text-[12.5px] text-[var(--adf-ui-text-muted)]">
        <Segment loading={loading.agentStats}>
          <Link onClick={() => setShowMeshGraph(true)} label="Open Mesh">
            <strong className="font-semibold text-[var(--adf-ui-text)]">{total}</strong> {total === 1 ? 'agent' : 'agents'}
          </Link>
        </Segment>
        <Dot />
        <Segment>
          {running === 0
            ? <><strong className="font-semibold text-[var(--adf-ui-text)]">0</strong> running</>
            : (
              <Link onClick={() => compact ? useCompactNavigationStore.getState().setPanel('agents') : toggle('running')} pressed={compact ? undefined : detail === 'running'} label="Show the running agents">
                <strong className="font-semibold text-[var(--adf-ui-text)]">{running}</strong> running
              </Link>
            )}
        </Segment>
        {failing > 0 && (
          <>
            <Dot />
            <Segment>
              <Link onClick={() => toggle('failing')} pressed={detail === 'failing'} label="Show the failing agents">
                <strong className="font-semibold text-[var(--adf-ui-danger)]">{failing}</strong>{' '}
                <span className="text-[var(--adf-ui-danger)]">{failing === 1 ? 'agent failing' : 'agents failing'}</span>
              </Link>
            </Segment>
          </>
        )}
        <Dot />
        <Segment loading={loading.quick}>
          <Link onClick={() => openSettingsAt('usage')} label="Open usage in Settings">
            <strong className="font-semibold text-[var(--adf-ui-text)]">{formatTokens(todayTokens)}</strong> tokens today
          </Link>
        </Segment>
        {failedProviders > 0 && (
          <>
            <Dot />
            <button
              type="button"
              onClick={() => openSettingsAt('providers')}
              className="rounded px-1 text-[var(--adf-ui-danger)] hover:underline"
            >
              {failedProviders} provider{failedProviders === 1 ? '' : 's'} failing
            </button>
          </>
        )}
        {offlineProviders > 0 && (
          <>
            <Dot />
            <button
              type="button"
              onClick={() => openSettingsAt('providers')}
              className="rounded px-1 text-[var(--adf-ui-text-muted)] hover:underline"
            >
              {offlineProviders} provider{offlineProviders === 1 ? '' : 's'} offline
            </button>
          </>
        )}
        <HostBindingsWaiting onOpen={() => openSettingsAt('compute')} />
        <McpAccessWaiting onOpen={() => openSettingsAt('mcps')} />
        <span className="flex-1" />
        {back || <button
          type="button"
          data-home-mesh
          onClick={() => setShowMeshGraph(true)}
          className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-[12px] text-[var(--adf-ui-text-muted)] transition-colors hover:bg-[var(--adf-ui-surface-hover)] hover:text-[var(--adf-ui-text)]"
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
            <circle cx="6" cy="6" r="2.5" /><circle cx="18" cy="8" r="2.5" /><circle cx="12" cy="18" r="2.5" />
            <path d="M8.3 7 15.6 8.5M7.5 8.2l3.2 7.6M16.6 10.2l-3.2 5.6" />
          </svg>
          Mesh
        </button>}
      </div>
      {detail && <AgentList rows={detail === 'running' ? runningRows : failingRows} kind={detail} />}
    </div>
  )
}

/**
 * The unfolded list under the line: one row per agent, its name opening
 * the agent, Stop on the right. Empty rows mean the count and the tree
 * disagree for a moment (an agent stopping, a folder just untracked).
 */
export function AgentList({ rows, kind }: { rows: RunningAgentRow[]; kind: Detail }) {
  const { openFile } = useAdfFile()
  const [stopping, setStopping] = useState<Set<string>>(new Set())

  const stop = async (fp: string, name: string) => {
    setStopping((s) => new Set(s).add(fp))
    try {
      // The open agent now, by runtime and path: a row of this window's runtime is it only when the open agent is too.
      if (fp === openAgentKey()) {
        await window.adfApi.stopAgent()
        useAgentStore.getState().setState('off')
      } else {
        await window.adfApi.stopBackgroundAgent(fp)
      }
    } catch (err) {
      reportFailure(`${name} did not stop`, err)
    } finally {
      setStopping((s) => { const n = new Set(s); n.delete(fp); return n })
    }
  }

  return (
    <ul className="mt-2 divide-y divide-[var(--adf-ui-separator)] rounded-lg border border-[var(--adf-ui-border)] bg-[var(--adf-ui-surface)] text-[12.5px]">
      {rows.length === 0 && (
        <li className="px-3 py-2 text-[var(--adf-ui-text-subtle)]">No {kind === 'failing' ? 'failing' : 'running'} agents</li>
      )}
      {rows.map(({ file, folderHint }) => {
        const name = file.agentName ?? file.fileName.replace(/\.adf$/i, '')
        const busy = stopping.has(file.filePath)
        return (
          <li key={file.filePath} className="flex items-center gap-2 px-3 py-1.5">
            <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${kind === 'failing' ? 'bg-[var(--adf-ui-danger)]' : 'bg-emerald-500'}`} aria-hidden />
            <button
              type="button"
              onClick={() => { void openFile(file.filePath) }}
              className="min-w-0 truncate text-left text-[var(--adf-ui-text)] hover:underline"
            >
              {name}
            </button>
            {folderHint && <span className="truncate text-[11px] text-[var(--adf-ui-text-subtle)]">{folderHint}</span>}
            <span className="flex-1" />
            <button
              type="button"
              onClick={() => { void stop(file.filePath, name) }}
              disabled={busy}
              className="rounded-md border border-[var(--adf-ui-border)] px-2 py-0.5 text-[11.5px] text-[var(--adf-ui-text-muted)] transition-colors hover:border-[var(--adf-ui-danger)] hover:text-[var(--adf-ui-danger)] disabled:opacity-50"
            >
              {busy ? 'Stopping…' : 'Stop'}
            </button>
          </li>
        )
      })}
    </ul>
  )
}

function Link({ onClick, label, pressed, children }: { onClick: () => void; label: string; pressed?: boolean; children: React.ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      aria-pressed={pressed}
      className={`rounded px-1 transition-colors hover:bg-[var(--adf-ui-surface-hover)] hover:text-[var(--adf-ui-text)] ${pressed ? 'bg-[var(--adf-ui-surface-hover)]' : ''}`}
    >
      {children}
    </button>
  )
}

function Segment({ children, loading }: { children: React.ReactNode; loading?: boolean }) {
  if (loading) return <span className="inline-block h-3.5 w-16 animate-pulse rounded bg-[var(--adf-ui-surface-raised)] align-middle" aria-busy="true" />
  return <span className="whitespace-nowrap">{children}</span>
}

function Dot() {
  return <span className="text-[var(--adf-ui-text-subtle)]" aria-hidden>·</span>
}
