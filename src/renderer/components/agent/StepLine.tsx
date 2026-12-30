import { useState, type CSSProperties } from 'react'
import type { LoopStep } from '../../utils/loop-activity'
import { toolStepLabel } from '../../../shared/utils/tool-step-label'
import { useAgentStore } from '../../stores/agent.store'
import { useNow } from '../../hooks/useNow'
import { TurnPhase } from '../local-models/TurnPhase'
import { OrbitalAvatar, useOpenAgentOrbitalSeed } from '../orbital'
import { formatElapsed } from './overview/overview-tasks-model'
import { playNext } from './step-moves'

export function stepLabel(step: LoopStep): string {
  switch (step.kind) {
    case 'starting': return 'Starting agent…'
    case 'thinking': return 'Thinking…'
    case 'writing': return 'Writing…'
    case 'compacting': return 'Compacting…'
    case 'call':
    case 'tool': return `${toolStepLabel(step.tool, step.input, step.kind === 'call' ? 'writing' : 'running')}…`
  }
}

/** The transcript's last line while the agent works: its avatar, the current step and the step's time. */
export function StepLine({ step, model }: { step: LoopStep; model: { provider: string; model_id?: string } | undefined }) {
  const seed = useOpenAgentOrbitalSeed()
  const icon = useAgentStore((s) => s.config?.icon)
  const iconSeed = useAgentStore((s) => s.config?.id)
  // A new step lets the running move finish: the next one is picked when it ends.
  const [played, setPlayed] = useState(() => playNext(step.kind))
  const { move, seconds } = played[played.length - 1]
  return (
    <div className="flex items-center gap-2 px-4 py-2 font-mono text-xs text-[var(--ink-muted)]">
      <span
        className="adf-step-avatar flex shrink-0"
        style={{ '--step-move': `adf-step-${move}`, '--step-time': `${seconds}s` } as CSSProperties}
        onAnimationEnd={() => setPlayed(playNext(step.kind, played))}
        aria-hidden="true"
      >
        <OrbitalAvatar seed={seed} icon={icon} iconSeed={iconSeed} size={20} emojiSize={16} animated />
      </span>
      <span className="min-w-0 truncate" role="status">
        <TurnPhase phase={stepLabel(step)} model={model} />
      </span>
      <StepTime key={`${step.kind}:${step.since}`} since={step.since} />
    </div>
  )
}

/** Its own component, so a tick renders only the time. */
function StepTime({ since }: { since: number | undefined }) {
  const [mountedAt] = useState(() => Date.now())
  const elapsed = useNow(1000) - (since ?? mountedAt)
  if (elapsed < 1000) return null
  return <span className="shrink-0 tabular-nums text-[var(--ink-faint)]" aria-hidden="true">· {formatElapsed(elapsed)}</span>
}
