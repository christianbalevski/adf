import { useCallback, useEffect, useMemo, useState } from 'react'
import { Dialog } from '../common/Dialog'
import { Tooltip } from '../common/Tooltip'
import { Button } from '../ui'
import { MAIN_LOOP, selectLoopSlice, useAgentStore } from '../../stores/agent.store'
import { loopColor } from '../../utils/loop-color'
import { useCompactThreshold } from '../local-models/useCompactThreshold'
import { breakdownTags, calibrationNote, resolveHostThreshold, resolveLoopThreshold } from '../../../shared/utils/context-breakdown'
import type { ContextBreakdown, ContextBreakdownToolGroup } from '../../../shared/types/ipc.types'
import { formatTokenCount } from '../../utils/token-estimate'
import { formatUsd } from '../../utils/format-usd'
import { openApi } from '../../utils/runtime-api'

/** Kept under this name for StatusBar; the one renderer token formatter lives in utils/token-estimate. */
export const formatTokens = formatTokenCount
export { formatUsd }

// The executor's compact-threshold resolution order (host and per loop) is
// shared with the daemon's GET /agents/:id/context (the terminal app's /context).
export { resolveHostThreshold, resolveLoopThreshold }

/** Cycled through for per-{{file}} bar segments — blue-family shades so they
 *  read as subdivisions of the system prompt, distinct from the other parts. */
const FILE_COLORS = ['bg-cyan-400', 'bg-blue-400', 'bg-indigo-400', 'bg-sky-300']

interface BarSegment {
  key: string
  label: string
  color: string
  tokens: number
}

function Row({
  label,
  tokens,
  indent,
  bold,
  tag,
  onClick,
  expanded
}: {
  label: string
  tokens: number
  indent?: boolean
  bold?: boolean
  /** How the figure was obtained: "≈ estimate" or "measured". */
  tag?: string
  /** Present on expandable group rows — toggles the per-tool sub-rows. */
  onClick?: () => void
  expanded?: boolean
}) {
  const inner = (
    <>
      <span className={`truncate ${bold ? 'font-semibold text-[var(--adf-ui-text)]' : indent ? 'text-[var(--adf-ui-text-subtle)]' : 'text-[var(--adf-ui-text-muted)]'}`}>
        {onClick && (
          <span className="mr-1 inline-block w-2 text-[var(--adf-ui-text-subtle)]">{expanded ? '▾' : '▸'}</span>
        )}
        {label}
      </span>
      {tag && <span className="ml-2 shrink-0 text-[10px] text-[var(--adf-ui-text-subtle)]">{tag}</span>}
      <span className={`ml-auto shrink-0 pl-3 font-mono tabular-nums ${bold ? 'font-semibold text-[var(--adf-ui-text)]' : 'text-[var(--adf-ui-text-subtle)]'}`}>
        {formatTokens(tokens)}
      </span>
    </>
  )
  // Indent via padding, not margin: group rows are w-full buttons, and a
  // margin would push their token column past the un-indented rows' edge.
  const cls = `flex items-baseline text-xs ${indent ? 'pl-4' : ''}`
  if (onClick) {
    return (
      <button type="button" onClick={onClick} className={`${cls} w-full text-left hover:text-[var(--adf-ui-text)]`}>
        {inner}
      </button>
    )
  }
  return <div className={cls}>{inner}</div>
}

function ToolGroup({ group, tag }: { group: ContextBreakdownToolGroup; tag?: string }) {
  const [expanded, setExpanded] = useState(false)
  const sorted = [...group.tools].sort((a, b) => b.tokens - a.tokens)
  return (
    <>
      <Row
        label={`${group.source} (${group.tools.length})`}
        tokens={group.tokens}
        indent
        tag={tag}
        onClick={() => setExpanded((e) => !e)}
        expanded={expanded}
      />
      {expanded && (
        // A big MCP server expands to 100+ rows — scroll inside the group so
        // the modal itself stays a fixed, scannable height.
        <div className="max-h-44 space-y-1 overflow-y-auto">
          {sorted.map((tool) => (
            <div key={tool.name} className="flex items-baseline pl-8 pr-1 text-xs">
              <span className="truncate font-mono text-[var(--adf-ui-text-subtle)]">{tool.name}</span>
              {tag && <span className="ml-2 shrink-0 text-[10px] text-[var(--adf-ui-text-subtle)]">{tag}</span>}
              <span className="ml-auto shrink-0 pl-3 font-mono tabular-nums text-[var(--adf-ui-text-subtle)]">
                {formatTokens(tool.tokens)}
              </span>
            </div>
          ))}
        </div>
      )}
    </>
  )
}

/**
 * One tab of the loop selector. Identity colour paints the underline, never a
 * dot — same rule the loops panel's own strip follows (see `loop-color`).
 */
function LoopPickerTab({
  name,
  active,
  onSelect
}: {
  name: string
  active: boolean
  onSelect: (name: string) => void
}) {
  const color = loopColor(name)
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      onClick={() => onSelect(name)}
      className={`shrink-0 border-b-2 px-2 pb-1 text-xs transition-colors ${
        active
          ? `${color.accent} ${color.underline} font-medium`
          : `${color.underlineMuted} text-[var(--adf-ui-text-muted)] hover:text-[var(--adf-ui-text)]`
      }`}
    >
      {name}
    </button>
  )
}

/**
 * Per-request context cost breakdown for ONE loop of the open agent, opened
 * from the status-bar context gauge. Fetches on open; that loop must have a
 * live executor for there to be anything to measure (null otherwise).
 *
 * Everything shown is CURRENT context (what the next request would carry) plus
 * that loop's last completed call — both per-executor figures the loop already
 * reports. There is deliberately no cumulative/historical spend section: no
 * event carries cross-loop totals, so summing anything here would be invented.
 */
export function ContextBreakdownModal({
  open,
  onClose,
  filePath,
  threshold,
  initialLoop
}: {
  open: boolean
  onClose: () => void
  filePath: string | null
  /** The HOST loop's compact threshold; inner loops resolve their own from config. */
  threshold: number
  /** Which loop to open on — the tab the user was looking at. Defaults to main. */
  initialLoop?: string
}) {
  const [breakdown, setBreakdown] = useState<ContextBreakdown | null>(null)
  const [loading, setLoading] = useState(false)
  // The loops, not the config: AgentConfig replaces the config on every
  // keystroke, and this modal stays mounted while closed.
  const loops = useAgentStore((s) => s.config?.loops)
  // WHICH loops have a slice, as a stable string. The `sideLoops` record itself
  // gets a new identity on every streaming delta of every loop, and this modal
  // stays mounted (Dialog renders its children while closed) — subscribing to
  // the record would re-render it on every token.
  const reportedLoops = useAgentStore((s) => Object.keys(s.sideLoops).sort().join('\u0000'))

  // Selector contents: main, then every inner loop that has actually reported
  // something this session (a slice exists). A declared-but-silent loop would
  // only ever offer an empty tab, so it stays out of the strip. Disabled loops
  // stay in, as they do in the loop strip, so the modal opens on the tab the
  // user is viewing; they measure nothing and say why.
  const loopTabs = useMemo(() => {
    const reported = new Set(reportedLoops ? reportedLoops.split('\u0000') : [])
    const declared = (loops ?? []).filter(
      (l) => l.name && l.name !== MAIN_LOOP && reported.has(l.name)
    )
    return [MAIN_LOOP, ...declared.map((l) => l.name)]
  }, [loops, reportedLoops])

  const [selected, setSelected] = useState<string>(initialLoop ?? MAIN_LOOP)
  // Re-anchor on the viewed loop each time the modal opens, not on every render
  // of the parent — a tab picked inside the modal must survive a refetch.
  useEffect(() => {
    if (open) setSelected(initialLoop ?? MAIN_LOOP)
  }, [open, initialLoop])
  // A loop can be disabled or dropped while the modal is open.
  const loop = loopTabs.includes(selected) ? selected : MAIN_LOOP
  const isMain = loop === MAIN_LOOP
  const loopDisabled = !isMain && loops?.find((l) => l.name === loop)?.enabled === false

  const tokenUsage = useAgentStore((s) => selectLoopSlice(s, loop).tokenUsage)
  // The caller's figure for main when it runs; a local model's context can lower either.
  const compacts = useCompactThreshold(loop, breakdown?.overhead_tokens)
  const loopThreshold = isMain ? Math.min(threshold, compacts.value) : compacts.value

  const fetchBreakdown = useCallback(async () => {
    if (!filePath) {
      setBreakdown(null)
      return
    }
    setLoading(true)
    try {
      setBreakdown(await openApi().getContextBreakdown(filePath, loop))
    } catch {
      setBreakdown(null)
    } finally {
      setLoading(false)
    }
  }, [filePath, loop])

  useEffect(() => {
    if (open) void fetchBreakdown()
  }, [open, fetchBreakdown])

  const b = breakdown
  // {{file}} injections get their own slices carved out of the system prompt,
  // so the bar shows where that section's weight actually comes from.
  const segments: BarSegment[] = []
  if (b) {
    const fileTokens = b.injected_files.reduce((sum, f) => sum + f.tokens, 0)
    segments.push({
      key: 'system',
      label: 'System prompt',
      color: 'bg-sky-500',
      tokens: Math.max(0, b.system_prompt_tokens - fileTokens)
    })
    b.injected_files.forEach((f, i) =>
      segments.push({
        key: `file:${f.path}`,
        label: f.path,
        color: FILE_COLORS[i % FILE_COLORS.length],
        tokens: f.tokens
      })
    )
    segments.push({ key: 'tools', label: 'Tools', color: 'bg-violet-500', tokens: b.tools_total_tokens })
    segments.push({ key: 'messages', label: 'Conversation', color: 'bg-emerald-500', tokens: b.messages_tokens })
    segments.push({ key: 'dynamic', label: 'Dynamic instructions', color: 'bg-amber-500', tokens: b.dynamic_instructions_tokens })
  }
  const total = segments.reduce((sum, seg) => sum + seg.tokens, 0)
  // Scale against the compact threshold so the empty track reads as headroom;
  // an over-threshold context simply fills the bar.
  const scale = Math.max(total, loopThreshold, 1)

  const hasLastCall = tokenUsage.input > 0
  // Calibrated: every part is scaled to the last call's real prompt size and
  // only content added since is an estimate. Uncalibrated: all of it is.
  const cal = b?.calibration
  const tags = breakdownTags(cal)
  const partTag = cal ? undefined : tags.part

  return (
    <Dialog open={open} onClose={onClose} title="Context breakdown" wide>
      {/* Loop selector. A single-loop agent (or one whose inner loops have never
          spoken) gets no strip at all — zero change from the pre-loops modal. */}
      {loopTabs.length > 1 && (
        <div
          role="tablist"
          aria-label="Loop"
          className="scrollbar-none mb-3 flex items-center gap-1 overflow-x-auto border-b border-[var(--adf-ui-separator)]"
        >
          {loopTabs.map((name) => (
            <LoopPickerTab key={name} name={name} active={name === loop} onSelect={setSelected} />
          ))}
        </div>
      )}
      {loading && !b ? (
        <p className="text-xs text-[var(--adf-ui-text-muted)]">Measuring context…</p>
      ) : !b ? (
        <p className="text-xs text-[var(--adf-ui-text-muted)]">
          {isMain
            ? 'No breakdown available — the agent hasn’t run yet.'
            : loopDisabled
              ? 'This loop is disabled, so it has no context to measure.'
              : 'No context data yet — this loop has not run in this session.'}
        </p>
      ) : (
        <div className="space-y-4">
          {/* Proportions vs. the auto-compact threshold */}
          <div>
            <div className="flex h-2.5 w-full overflow-hidden rounded-full bg-[var(--adf-ui-canvas)] ring-1 ring-inset ring-[var(--adf-ui-separator)]">
              {segments.map((seg) => (
                <Tooltip
                  key={seg.key}
                  tip={`${seg.label}: ${formatTokens(seg.tokens)}`}
                  className={`block h-full ${seg.color}`}
                  style={{ width: `${(seg.tokens / scale) * 100}%` }}
                />
              ))}
            </div>
            <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px] text-[var(--adf-ui-text-muted)]">
              {segments.map((seg) => (
                <span key={seg.key} className="flex items-center gap-1">
                  <span className={`h-2 w-2 rounded-sm ${seg.color}`} />
                  {seg.label}
                </span>
              ))}
              <span className="ml-auto font-mono tabular-nums">
                {formatTokens(total)} / {formatTokens(loopThreshold)} before auto-compact
              </span>
            </div>
          </div>

          {/* Per-part rows, settings-table style */}
          <div className="space-y-1.5 rounded-[var(--adf-ui-control-radius)] bg-[var(--adf-ui-canvas)] p-3 ring-1 ring-inset ring-[var(--adf-ui-separator)]">
            <Row label="System prompt" tokens={b.system_prompt_tokens} tag={partTag} />
            {b.injected_files.map((f) => (
              <Row key={f.path} label={f.path} tokens={f.tokens} indent tag={partTag} />
            ))}
            <Row label="Tools" tokens={b.tools_total_tokens} tag={partTag} />
            {b.tool_groups.map((group) => (
              <ToolGroup key={group.source} group={group} tag={partTag} />
            ))}
            {/* Sum of the two sections above — reads as their subtotal. */}
            <div className="border-t border-[var(--adf-ui-separator)] pt-1.5">
              <Row label="Fixed overhead" tokens={b.overhead_tokens} bold tag={partTag} />
              <p className="mt-0.5 text-[10px] text-[var(--adf-ui-text-subtle)]">
                System prompt + tool schemas — sent with every request.
              </p>
            </div>
            <div className="border-t border-[var(--adf-ui-separator)] pt-1.5">
              <Row label="Dynamic instructions" tokens={b.dynamic_instructions_tokens} tag={partTag} />
            </div>
            <Row label="Conversation" tokens={b.messages_tokens - (cal?.since_last_call_tokens ?? 0)} tag={partTag} />
            {cal && <Row label="Since last call" tokens={cal.since_last_call_tokens} tag={tags.recent} />}
            <div className="border-t border-[var(--adf-ui-separator)] pt-1.5">
              <Row label="Total" tokens={total} bold tag={tags.total} />
              <p className="mt-0.5 text-[10px] text-[var(--adf-ui-text-subtle)]">
                {cal && 'Category counts are estimates calibrated to the last call. '}
                {calibrationNote(cal, formatTokens)}
              </p>
            </div>
          </div>

          {/* Last real call's usage (from the loop, not re-measured) */}
          <div>
            <div className="mb-1 text-xs font-semibold text-[var(--adf-ui-text)]">
              {isMain ? 'Last call' : `Last call (${loop})`}
            </div>
            {!hasLastCall ? (
              <p className="text-xs text-[var(--adf-ui-text-muted)]">No completed calls yet.</p>
            ) : (
              <div className="space-y-1.5 rounded-[var(--adf-ui-control-radius)] bg-[var(--adf-ui-canvas)] p-3 ring-1 ring-inset ring-[var(--adf-ui-separator)]">
                {/* Input already counts cache read + write, and output counts
                    reasoning (AI SDK usage semantics) — the indented rows are
                    parts of the row above them, not additions to it. */}
                <Row label="Input" tokens={tokenUsage.input} />
                {tokenUsage.cache_read != null && <Row label="of which cache read" tokens={tokenUsage.cache_read} indent />}
                {tokenUsage.cache_write != null && <Row label="of which cache write" tokens={tokenUsage.cache_write} indent />}
                <Row label="Output" tokens={tokenUsage.output} />
                {tokenUsage.reasoning != null && <Row label="of which reasoning" tokens={tokenUsage.reasoning} indent />}
                {tokenUsage.cost_usd != null && (
                  <div className="flex items-baseline text-xs">
                    <span className="text-[var(--adf-ui-text-muted)]">Cost</span>
                    <span className="ml-auto shrink-0 pl-3 font-mono tabular-nums text-[var(--adf-ui-text-subtle)]">
                      {formatUsd(tokenUsage.cost_usd)}
                    </span>
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="flex items-center justify-between">
            <span className="text-[10px] text-[var(--adf-ui-text-subtle)]">
              Measured {new Date(b.computed_at).toLocaleTimeString()}
            </span>
            <Button onClick={() => void fetchBreakdown()} variant="ghost" size="compact" disabled={loading}>
              {loading ? 'Refreshing…' : 'Refresh'}
            </Button>
          </div>
        </div>
      )}
    </Dialog>
  )
}
