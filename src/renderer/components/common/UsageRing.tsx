const RADIUS = 5.5
const LENGTH = 2 * Math.PI * RADIUS

/** A small ring filled to `percent`; empty when there is no figure. */
export function UsageRing({ percent, stroke }: { percent: number | undefined; stroke: string }) {
  return (
    <svg width={14} height={14} viewBox="0 0 14 14" aria-hidden="true" className="-rotate-90">
      <circle cx={7} cy={7} r={RADIUS} fill="none" strokeWidth={2} className="stroke-neutral-400 dark:stroke-neutral-500" />
      {percent != null && (
        <circle
          cx={7}
          cy={7}
          r={RADIUS}
          fill="none"
          strokeWidth={2}
          strokeLinecap={percent > 0 ? 'round' : 'butt'}
          strokeDasharray={`${(Math.max(0, Math.min(percent, 100)) / 100) * LENGTH} ${LENGTH}`}
          className={stroke}
        />
      )}
    </svg>
  )
}
