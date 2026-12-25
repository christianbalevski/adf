import { useCallback, useEffect, useRef, useState, memo } from 'react'
import { useVirtualizer, type VirtualItem } from '@tanstack/react-virtual'
import { Dialog } from '../common/Dialog'
import { useAgentStore } from '../../stores/agent.store'
import { useDocumentStore } from '../../stores/document.store'
import { useInboxStore } from '../../stores/inbox.store'
import { useDockPanelState } from '../../stores/dock-panel-state'
import { openApi, useOpenRuntime } from '../../utils/runtime-api'
import { absoluteTime, relativeTime } from '../../utils/relative-time'
import type { InboxMessage, RendererOutboxMessage } from '../../../shared/types/adf.types'
import { outboxReason } from '../../../shared/utils/outbox-text'

type StatusFilter = 'all' | 'unread' | 'read' | 'archived' | 'outbox'

const PAGE = 100
/** Each search reads the whole mailbox: it runs when typing pauses. */
const SEARCH_DEBOUNCE_MS = 200
type Message = InboxMessage | RendererOutboxMessage

/** `visible` is false in a closed phone drawer, which keeps its panel mounted. */
export function InboxPanel({ visible = true }: { visible?: boolean } = {}) {
  const filePath = useDocumentStore((s) => s.filePath)
  const runtime = useOpenRuntime()
  return filePath ? <AgentMailbox key={JSON.stringify([runtime, filePath])} visible={visible} /> : null
}

function AgentMailbox({ visible }: { visible: boolean }) {
  const counts = useInboxStore((s) => s.counts)
  const countStatus = useInboxStore((s) => s.countStatus)
  const [sentCount, setSentCount] = useState<number | null>(null)
  const [retrySent, setRetrySent] = useState<(() => void) | null>(null)
  const [revisions, setRevisions] = useState({ inbox: 0, outbox: 0 })
  useEffect(() => {
    const api = openApi()
    const inbox = useInboxStore.getState()
    if (inbox.countStatus === 'failed') inbox.refreshCounts(api)
    let latest = 0
    const load = () => {
      const call = ++latest
      setRetrySent(null)
      api.getOutbox({ countOnly: true }).then(({ outbox }) => outbox?.count).catch(() => null).then(count => {
        if (call !== latest) return
        if (count == null) setRetrySent(() => load)
        else setSentCount(count)
      })
    }
    load()
    const unsubscribe = api.onWorkspaceDataChanged?.(({ scope }) => {
      if (scope !== 'outbox' && scope !== 'inbox') return
      if (scope === 'outbox') load()
      setRevisions(prev => ({ ...prev, [scope]: prev[scope] + 1 }))
    })
    return () => {
      latest++
      unsubscribe?.()
      clearTimeout(searchTimer.current)
    }
  }, [])

  // Per agent, kept across tab switches (the dock unmounts this panel).
  const [filter, setFilter] = useDockPanelState<StatusFilter>('inbox', 'filter', 'all')
  const [search, setSearch] = useDockPanelState('inbox', 'search', '')
  const inboxMode = useAgentStore((s) => s.config?.messaging?.inbox_mode === true)
  const [term, setTerm] = useState(search.trim())
  const searchTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const changeSearch = (value: string) => {
    setSearch(value)
    clearTimeout(searchTimer.current)
    const next = value.trim()
    if (next) searchTimer.current = setTimeout(() => setTerm(next), SEARCH_DEBOUNCE_MS)
    else setTerm('')
  }
  // Messages that arrive while hidden are read once, when the panel shows again.
  const shownRevisions = useRef(revisions)
  if (visible) shownRevisions.current = revisions
  const revision = filter === 'outbox' ? shownRevisions.current.outbox : shownRevisions.current.inbox
  const tabCounts = { all: counts.unread + counts.read + counts.archived, ...counts, outbox: sentCount }
  const retryCount = filter === 'outbox' ? retrySent
    : countStatus === 'failed' ? () => useInboxStore.getState().refreshCounts(openApi()) : null
  const countKnown = filter === 'outbox' ? sentCount !== null && !retrySent : countStatus === 'ready'
  const showList = term || countKnown || tabCounts[filter]

  const [selected, setSelected] = useState<{ sent: boolean; detail?: Message | null } | null>(null)
  const openMessage = useCallback((message: Message) => {
    const selection = { sent: 'created_at' in message }
    setSelected(selection)
    const request = selection.sent
      ? openApi().getOutbox({ messageId: message.id }).then(r => r.outbox?.messages[0])
      : openApi().getInboxMessage(message.id).then(r => r.message)
    // Closing or opening another message invalidates this request.
    request.catch(() => null).then(detail => {
      setSelected(current => current === selection ? { ...selection, detail: detail ?? null } : current)
    })
  }, [])
  const detail = selected?.detail

  return (
    <div className="h-full flex flex-col">
      {/* Inbox mode off: messages go straight to the loop, but what the inbox
          and Sent already hold stays listed. */}
      {!inboxMode && (
        <div className="shrink-0 px-3 py-1.5 border-b border-neutral-200 dark:border-neutral-700 text-[11px] text-neutral-500 dark:text-neutral-400">
          Inbox mode off. New messages go to the loop.
        </div>
      )}
      {/* Filter bar */}
      <div className="shrink-0 px-3 py-2 space-y-1.5 border-b border-neutral-200 dark:border-neutral-700">
        <input
          value={search}
          onChange={(e) => changeSearch(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Escape') changeSearch('') }}
          placeholder="Search…"
          aria-label="Search messages"
          className="w-full h-6 text-xs px-2 border border-neutral-200 dark:border-neutral-700 rounded bg-white dark:bg-neutral-900 text-neutral-800 dark:text-neutral-200 placeholder:text-[var(--adf-ui-text-subtle)] outline-none focus:border-blue-400 min-w-0"
        />
        <div className="flex items-center gap-2">
          <div className="flex-1 flex rounded-md border border-neutral-200 dark:border-neutral-700 overflow-x-auto">
            {(['all', 'unread', 'read', 'archived', 'outbox'] as const).map((f) => (
              <button
                key={f}
                onClick={() => setFilter(f)}
                className={`flex-1 px-2 py-1 text-[10px] font-medium transition-colors ${
                  filter === f
                    ? 'bg-[var(--adf-ui-accent-subtle)] text-[var(--adf-ui-text)]'
                    : 'bg-white dark:bg-neutral-800 text-neutral-500 dark:text-neutral-400 hover:bg-neutral-50 dark:hover:bg-neutral-700'
                } ${f !== 'all' ? 'border-l border-neutral-200 dark:border-neutral-700' : ''}`}
              >
                {f === 'outbox' ? 'Sent' : f.charAt(0).toUpperCase() + f.slice(1)} ({f !== 'outbox' && countStatus !== 'ready' ? '…' : tabCounts[f] ?? '…'})
              </button>
            ))}
          </div>
        </div>
      </div>

      {retryCount && (
        <button className="shrink-0 text-xs py-2" onClick={retryCount}>Could not load message counts. Retry</button>
      )}
      {showList ? (
        <MailboxList
          key={JSON.stringify([filter, term])}
          revision={revision}
          filter={filter}
          search={term}
          total={tabCounts[filter] ?? 0}
          onSelect={openMessage}
        />
      ) : !retryCount && <p className="text-center text-xs py-2">Loading messages…</p>}

      <Dialog
        open={selected !== null}
        onClose={() => setSelected(null)}
        title={selected?.sent ? 'Sent Message' : 'Message'}
        wide
      >
        {detail === null ? <p>Could not load this message.</p>
          : !detail ? <p>Loading message…</p>
          : 'created_at' in detail ? <OutboxDetail message={detail} /> : <MessageDetail message={detail} />}
        <div className="mt-4 flex justify-end">
          <button
            className="px-3 py-1.5 text-xs bg-neutral-200 dark:bg-neutral-700 rounded hover:bg-neutral-300 dark:hover:bg-neutral-600"
            onClick={() => setSelected(null)}
          >
            Close
          </button>
        </div>
      </Dialog>
    </div>
  )
}

interface ListProps {
  revision: number
  filter: StatusFilter
  search: string
  onSelect: (message: Message) => void
}

function MailboxList({ total, ...props }: ListProps & { total: number }) {
  const scrollRef = useRef<HTMLDivElement>(null)
  // Searches have no cheap count. Keep one extra row to request the next
  // page as it comes into view, without counting every match up front.
  const [matches, setMatches] = useState({ count: 1, revision: props.revision })
  // Recheck a previously empty search on a push. Otherwise keep the same
  // scroll element and refetch just the pages around the current position.
  const searchCount = !matches.count && matches.revision !== props.revision ? 1 : matches.count
  const count = props.search ? searchCount : total
  const virtualizer = useVirtualizer({
    count,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 68,
    overscan: 8,
  })
  const pages = new Map<number, VirtualItem[]>()
  for (const row of virtualizer.getVirtualItems()) {
    const offset = Math.floor(row.index / PAGE) * PAGE
    if (!pages.has(offset)) pages.set(offset, [])
    pages.get(offset)!.push(row)
  }
  const empty = props.filter === 'outbox'
    ? props.search ? 'No sent messages match.' : 'No sent messages yet.'
    : props.search ? 'No messages match.' : props.filter === 'all' ? 'No messages yet.' : 'No messages match this filter.'

  return (
    <div ref={scrollRef} className="flex-1 min-h-0 overflow-y-auto p-2">
      {count === 0 ? (
        <p className="flex items-center justify-center h-full text-xs text-[var(--adf-ui-text-subtle)]">{empty}</p>
      ) : (
        <div className="relative" style={{ height: virtualizer.getTotalSize() }}>
          {[...pages].map(([offset, rows]) => (
            <MailboxPage key={offset} {...props} offset={offset} rows={rows}
              measure={virtualizer.measureElement} setMatches={setMatches} />
          ))}
        </div>
      )}
    </div>
  )
}

// Only pages overlapping the visible rows (plus overscan) are mounted. A
// workspace push refreshes those pages even when the total hasn't changed.
function MailboxPage({ filter, search, offset, rows, revision, measure, onSelect, setMatches }: ListProps & {
  offset: number
  rows: VirtualItem[]
  measure: (element: HTMLDivElement | null) => void
  setMatches: React.Dispatch<React.SetStateAction<{ count: number; revision: number }>>
}) {
  const [messages, setMessages] = useState<Message[]>([])
  const [failed, setFailed] = useState(false)
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    let active = true
    setFailed(false)
    const query = { offset, limit: PAGE, preview: true, search: search || undefined }
    const request = filter === 'outbox'
      ? openApi().getOutbox(query).then(result => result.outbox)
      : openApi().getInbox({ ...query, status: filter === 'all' ? undefined : filter }).then(result => result.inbox)
    request.then(page => {
      if (!active) return
      if (!page) return setFailed(true)
      setMessages(page.messages)
      if (search) {
        const end = offset + page.messages.length
        setMatches(previous => {
          // An empty deep page gives only an upper bound. Recheck page zero
          // directly instead of scanning every intervening page in reverse.
          if (offset && !page.messages.length) return { revision, count: Math.min(previous.count, PAGE) }
          return { revision, count: page.hasMore ? Math.max(previous.count, end + 1) : end }
        })
      }
    }, () => { if (active) setFailed(true) })
    return () => { active = false }
  }, [filter, search, offset, revision, retry, setMatches])

  return <>
    {failed && (
      <button className="sticky top-0 z-10 w-full bg-white dark:bg-neutral-900 text-xs py-2" onClick={() => setRetry(n => n + 1)}>
        Could not load messages. Retry
      </button>
    )}
    {rows.map(({ index, start }) => {
      const message = messages[index - offset]
      return (
        <div key={index} data-index={index} ref={message ? measure : undefined}
          className="absolute top-0 left-0 w-full pb-1.5" style={{ transform: `translateY(${start}px)` }}>
          {message
            ? 'created_at' in message
              ? <OutboxRow message={message} onSelect={onSelect} />
              : <MessageRow message={message} onSelect={onSelect} />
            : <div className="h-14 rounded-lg bg-neutral-100 dark:bg-neutral-800" />}
        </div>
      )
    })}
  </>
}

const MessageRow = memo(function MessageRow({ message, onSelect }: { message: InboxMessage; onSelect: (message: InboxMessage) => void }) {
  const isUnread = message.status === 'unread'
  const displayName = message.sender_alias || message.from

  return (
    <button
      onClick={() => onSelect(message)}
      className="w-full text-left rounded-lg p-2.5 transition-colors cursor-pointer bg-purple-50 dark:bg-purple-900/20 border border-purple-200 dark:border-purple-700 hover:bg-purple-100 dark:hover:bg-purple-900/30"
    >
      <div className="flex items-center gap-1.5 mb-1 min-w-0">
        {/* Unread indicator */}
        {isUnread && (
          <span className="w-1.5 h-1.5 rounded-full bg-blue-500 shrink-0" />
        )}
        <span
          className={`text-[10px] truncate min-w-0 text-purple-600 dark:text-purple-400 ${isUnread ? 'font-bold' : 'font-medium'}`}
          title={message.from}
        >
          {displayName}
        </span>
        {message.source && message.source !== 'mesh' && (
          <span
            className={`text-[9px] px-1.5 py-0.5 rounded-full shrink-0 ${sourceChipStyle(message.source)}`}
          >
            {message.source}
          </span>
        )}
        <StatusBadge status={message.status} />
        <VerificationBadge meta={message.meta} />
        <span className="ml-auto text-[9px] text-[var(--adf-ui-text-subtle)] shrink-0" title={absoluteTime(message.received_at)}>
          {formatTime(message.received_at)}
        </span>
      </div>
      {message.subject && (
        <div className={`text-[10px] text-purple-700 dark:text-purple-300 truncate mb-0.5 ${isUnread ? 'font-bold' : 'font-medium'}`}>
          {message.subject}
        </div>
      )}
      <div className={`text-xs truncate text-purple-800 dark:text-purple-300 ${isUnread ? 'font-semibold' : ''}`}>
        {message.content}
      </div>
    </button>
  )
})

const OutboxRow = memo(function OutboxRow({ message, onSelect }: { message: RendererOutboxMessage; onSelect: (message: RendererOutboxMessage) => void }) {
  const displayName = message.recipient_alias || message.to
  const reason = outboxReason(message.status, message.status_code)
  return (
    <button
      onClick={() => onSelect(message)}
      className="w-full text-left rounded-lg p-2.5 transition-colors cursor-pointer bg-indigo-50 dark:bg-indigo-900/20 border border-indigo-200 dark:border-indigo-700 hover:bg-indigo-100 dark:hover:bg-indigo-900/30"
    >
      <div className="flex items-center gap-1.5 mb-1 min-w-0">
        <span
          className="text-[10px] font-semibold truncate min-w-0 text-indigo-600 dark:text-indigo-400"
          title={message.to}
        >
          To: {displayName}
        </span>
        <OutboxStatusBadge status={message.status} />
        {message.status_code != null && (
          <span className="text-[9px] px-1.5 py-0.5 rounded-full bg-neutral-100 dark:bg-neutral-700 text-neutral-500 dark:text-neutral-400 shrink-0">
            {message.status_code}
          </span>
        )}
        <span className="ml-auto text-[9px] text-[var(--adf-ui-text-subtle)] shrink-0" title={absoluteTime(message.created_at)}>
          {formatTime(message.created_at)}
        </span>
      </div>
      {message.subject && (
        <div className="text-[10px] font-medium text-indigo-700 dark:text-indigo-300 truncate mb-0.5">
          {message.subject}
        </div>
      )}
      <div className="text-xs truncate text-indigo-800 dark:text-indigo-300">
        {message.content}
      </div>
      {reason && <div className="text-[10px] mt-0.5 text-[var(--adf-ui-text-muted)]">{reason}</div>}
    </button>
  )
})

const OutboxStatusBadge = memo(function OutboxStatusBadge({ status }: { status: RendererOutboxMessage['status'] }) {
  const styles: Record<RendererOutboxMessage['status'], string> = {
    pending: 'bg-[var(--status-draft-bg)] text-[var(--status-draft)]',
    sent: 'bg-[var(--status-info-bg)] text-[var(--status-info)]',
    delivered: 'bg-[var(--status-stable-bg)] text-[var(--status-stable)]',
    failed: 'bg-[var(--status-deprecated-bg)] text-[var(--status-deprecated)]'
  }
  return (
    <span className={`text-[9px] px-1.5 py-0.5 rounded-full font-medium shrink-0 ${styles[status]}`}>
      {status}
    </span>
  )
})

const OutboxDetail = memo(function OutboxDetail({ message }: { message: RendererOutboxMessage }) {
  return (
    <div className="space-y-3">
      <div className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
        <MetaRow label="To" value={message.recipient_alias ? `${message.recipient_alias} (${message.to})` : message.to} mono />
        <MetaRow label="From" value={message.sender_alias ? `${message.sender_alias} (${message.from})` : message.from} mono />
        <MetaRow label="Reply-To" value={message.reply_to} mono />
        <MetaRow label="Subject" value={message.subject} />

        <span className="text-[var(--adf-ui-text-subtle)]">Status</span>
        <span className="flex items-center gap-1.5">
          <OutboxStatusBadge status={message.status} />
        </span>
        <MetaRow label="Reason" value={outboxReason(message.status, message.status_code)} />

        <MetaRow label="Status Code" value={message.status_code?.toString()} />
        <MetaRow label="Created" value={message.created_at} />
        <MetaRow label="Delivered" value={message.status === 'delivered' ? message.delivered_at : null} />
        <MetaRow label="Thread ID" value={message.thread_id} mono />
        <MetaRow label="Parent ID" value={message.parent_id} mono />
        <MetaRow label="ID" value={message.id} mono />
      </div>

      <div className="border-t border-neutral-200 dark:border-neutral-700 pt-3">
        <label className="block text-[10px] text-[var(--adf-ui-text-subtle)] uppercase tracking-wider mb-1">
          Content
        </label>
        <pre className="whitespace-pre-wrap overflow-auto max-h-[50vh] text-xs font-mono text-neutral-800 dark:text-neutral-200 bg-neutral-50 dark:bg-neutral-900 rounded-lg p-3 border border-neutral-200 dark:border-neutral-700">
          {message.content}
        </pre>
      </div>
    </div>
  )
})

const MetaRow = memo(function MetaRow({ label, value, mono }: { label: string; value?: string | number | null; mono?: boolean }) {
  if (value == null || value === '') return null
  return (
    <>
      <span className="text-[var(--adf-ui-text-subtle)]">{label}</span>
      <span className={`text-neutral-700 dark:text-neutral-300 ${mono ? 'font-mono text-[10px]' : ''}`}>
        {typeof value === 'number' ? new Date(value).toLocaleString() : value}
      </span>
    </>
  )
})

const MessageDetail = memo(function MessageDetail({ message }: { message: InboxMessage }) {
  return (
    <div className="space-y-3">
      {/* Metadata grid */}
      <div className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
        <MetaRow label="From" value={message.sender_alias ? `${message.sender_alias} (${message.from})` : message.from} mono />
        <MetaRow label="To" value={message.to} mono />
        {/* Senders stamp reply_to before knowing the delivery route (commonly
            loopback), and it's signature-covered so it can't be rewritten.
            The runtime records the transport-observed route separately —
            show that as the working address when the two differ. */}
        {message.return_path && message.return_path !== message.reply_to ? (
          <>
            <span className="text-[var(--adf-ui-text-subtle)]">Reply-To</span>
            <span className="font-mono text-[10px] text-neutral-700 dark:text-neutral-300">
              {message.return_path}
              <span className="ml-1.5 font-sans text-[9px] px-1.5 py-0.5 rounded-full bg-sky-100 dark:bg-sky-900/30 text-sky-600 dark:text-sky-400">
                observed route
              </span>
            </span>
            <MetaRow label="As sent" value={message.reply_to} mono />
          </>
        ) : (
          <MetaRow label="Reply-To" value={message.reply_to} mono />
        )}
        <MetaRow label="Subject" value={message.subject} />
        <MetaRow label="Source" value={message.source} />
        <MetaRow label="Network" value={message.network} />

        <span className="text-[var(--adf-ui-text-subtle)]">Status</span>
        <StatusBadge status={message.status} />

        {(message.meta?.message_verified != null || message.meta?.payload_verified != null || message.meta?.identity_verified != null || message.meta?.payload_encrypted != null) && (
          <>
            <span className="text-[var(--adf-ui-text-subtle)]">Security</span>
            <span className="flex items-center gap-1.5 flex-wrap">
              <VerificationBadge meta={message.meta} />
              {message.meta?.payload_encrypted === true && (
                <span
                  className="text-[9px] px-1.5 py-0.5 rounded-full shrink-0 bg-violet-100 dark:bg-violet-900/30 text-violet-600 dark:text-violet-400 font-medium"
                  title="Payload was end-to-end encrypted to this agent's key and decrypted on receipt"
                >
                  encrypted
                </span>
              )}
              {message.meta?.message_verified === true && message.meta?.payload_verified !== true && (
                <span className="text-[10px] text-[var(--adf-ui-text-subtle)]">message only</span>
              )}
              {message.meta?.message_verified === true && message.meta?.payload_verified === true && (
                <span className="text-[10px] text-[var(--adf-ui-text-subtle)]">message + payload</span>
              )}
            </span>
          </>
        )}

        <MetaRow label="Received" value={message.received_at} />
        <MetaRow label="Sent" value={message.sent_at} />
        <MetaRow label="Thread ID" value={message.thread_id} mono />
        <MetaRow label="Parent ID" value={message.parent_id} mono />
        <MetaRow label="ID" value={message.id} mono />
      </div>

      {/* Source context */}
      {message.source_context && Object.keys(message.source_context).length > 0 && (
        <div className="border-t border-neutral-200 dark:border-neutral-700 pt-3">
          <label className="block text-[10px] text-[var(--adf-ui-text-subtle)] uppercase tracking-wider mb-1">
            Source Context
          </label>
          <div className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
            {Object.entries(message.source_context).map(([key, val]) => (
              <MetaRow key={key} label={key} value={String(val)} mono />
            ))}
          </div>
        </div>
      )}

      {/* Attachments */}
      {message.attachments && message.attachments.length > 0 && (
        <div className="border-t border-neutral-200 dark:border-neutral-700 pt-3">
          <label className="block text-[10px] text-[var(--adf-ui-text-subtle)] uppercase tracking-wider mb-1">
            Attachments ({message.attachments.length})
          </label>
          <div className="space-y-1">
            {message.attachments.map((att, i) => (
              <div key={i} className="text-xs text-neutral-700 dark:text-neutral-300 font-mono bg-neutral-50 dark:bg-neutral-800 rounded px-2 py-1">
                {att.filename} <span className="text-[var(--adf-ui-text-subtle)]">({att.content_type}{att.size_bytes != null ? `, ${formatSize(att.size_bytes)}` : ''})</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Content */}
      <div className="border-t border-neutral-200 dark:border-neutral-700 pt-3">
        <label className="block text-[10px] text-[var(--adf-ui-text-subtle)] uppercase tracking-wider mb-1">
          Content
        </label>
        <pre className="whitespace-pre-wrap overflow-auto max-h-[50vh] text-xs font-mono text-neutral-800 dark:text-neutral-200 bg-neutral-50 dark:bg-neutral-900 rounded-lg p-3 border border-neutral-200 dark:border-neutral-700">
          {message.content}
        </pre>
      </div>

      {/* Raw original message */}
      {message.original_message && <RawMessageSection rawMessage={message.original_message} />}
    </div>
  )
})

const RawMessageSection = memo(function RawMessageSection({ rawMessage }: { rawMessage: string }) {
  const [expanded, setExpanded] = useState(false)
  let formatted: string
  try {
    formatted = JSON.stringify(JSON.parse(rawMessage), null, 2)
  } catch {
    formatted = rawMessage
  }
  return (
    <div className="border-t border-neutral-200 dark:border-neutral-700 pt-3">
      <button
        onClick={() => setExpanded(!expanded)}
        className="flex items-center gap-1 text-[10px] text-[var(--adf-ui-text-subtle)] uppercase tracking-wider mb-1 hover:text-neutral-600 dark:hover:text-neutral-300"
      >
        <span className="text-[8px]">{expanded ? '\u25BC' : '\u25B6'}</span>
        Raw Message
      </button>
      {expanded && (
        <pre className="whitespace-pre-wrap overflow-auto max-h-[40vh] text-[10px] font-mono text-neutral-600 dark:text-neutral-400 bg-neutral-50 dark:bg-neutral-900 rounded-lg p-3 border border-neutral-200 dark:border-neutral-700">
          {formatted}
        </pre>
      )}
    </div>
  )
})

const StatusBadge = memo(function StatusBadge({ status }: { status: InboxMessage['status'] }) {
  const styles: Record<InboxMessage['status'], string> = {
    unread: 'bg-[var(--status-info-bg)] text-[var(--status-info)]',
    read: 'bg-[var(--paper-sunken)] text-[var(--ink-faint)]',
    archived: 'bg-[var(--status-stable-bg)] text-[var(--status-stable)]'
  }

  return (
    <span className={`text-[9px] px-1.5 py-0.5 rounded-full font-medium ${styles[status]}`}>
      {status}
    </span>
  )
})

/** Verification badge for signed/unsigned messages. */
const VerificationBadge = memo(function VerificationBadge({ meta }: { meta?: Record<string, unknown> }) {
  if (!meta) return null
  const msgVerified = meta.message_verified
  const payVerified = meta.payload_verified
  const idVerified = meta.identity_verified
  // Only show if verification data exists (message went through ALF pipeline or WS cold path)
  if (msgVerified == null && payVerified == null && idVerified == null) return null

  if (msgVerified === true && payVerified === true) {
    return (
      <span
        className="text-[9px] px-1.5 py-0.5 rounded-full shrink-0 bg-green-100 dark:bg-green-900/30 text-green-600 dark:text-green-400 font-medium"
        title="Message and payload signatures verified"
      >
        signed
      </span>
    )
  }
  if (msgVerified === true) {
    return (
      <span
        className="text-[9px] px-1.5 py-0.5 rounded-full shrink-0 bg-green-100 dark:bg-green-900/30 text-green-600 dark:text-green-400 font-medium"
        title="Message signature verified"
      >
        signed
      </span>
    )
  }
  if (idVerified === false) {
    return (
      <span
        className="text-[9px] px-1.5 py-0.5 rounded-full shrink-0 bg-[var(--status-draft-bg)] text-[var(--status-draft)] font-medium"
        title="Sender identity not cryptographically verified (WebSocket)"
      >
        unverified
      </span>
    )
  }
  return (
    <span
      className="text-[9px] px-1.5 py-0.5 rounded-full shrink-0 bg-neutral-100 dark:bg-neutral-700 text-[var(--adf-ui-text-subtle-on-fill)] font-medium"
      title="No signature"
    >
      unsigned
    </span>
  )
})

/** Color mapping for known adapter sources. */
function sourceChipStyle(source: string): string {
  switch (source) {
    case 'telegram':
      return 'bg-blue-100 dark:bg-blue-900/30 text-blue-600 dark:text-blue-400'
    default:
      return 'bg-purple-100 dark:bg-purple-900/30 text-purple-500 dark:text-purple-400'
  }
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function formatTime(timestamp: number): string {
  return relativeTime(timestamp, Date.now())
}
