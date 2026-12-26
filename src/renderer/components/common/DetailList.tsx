import { WARNING, type HostBindingDetail } from '../../../shared/utils/host-stream-bindings'

/** Details that the runtime read and escaped, whole: a label and its value per line. */
export function DetailList({ details }: { details: HostBindingDetail[] }) {
  return (
    <dl className="grid grid-cols-[fit-content(35%)_minmax(0,1fr)] gap-x-2 gap-y-0.5">
      {details.map((detail, i) => (
        <div key={i} className="contents">
          <dt className={detail.label === WARNING ? 'font-semibold text-[var(--adf-ui-warning)]' : 'text-[var(--adf-ui-text-muted)]'}>{detail.label}</dt>
          <dd dir="ltr" className={`m-0 whitespace-pre-wrap font-mono [overflow-wrap:anywhere] [unicode-bidi:isolate] ${detail.label === WARNING ? 'text-[var(--adf-ui-warning)]' : ''}`}>{detail.value}</dd>
        </div>
      ))}
    </dl>
  )
}
