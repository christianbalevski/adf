import { useMemo, useRef, useState } from 'react'
import { Dialog } from './Dialog'
import { Tooltip } from './Tooltip'
import { useBrowserSessionControls } from '../../utils/browser-session'
import { useCompactWebLayout } from '../../hooks/useCompactWebLayout'
import { useAppStore } from '../../stores/app.store'
import { useTrackedDirsStore } from '../../stores/tracked-dirs.store'
import { OrbitalAvatar, useAgentAvatarMode } from '../orbital/OrbitalAvatar'
import { agentAvatarEmoji } from '../orbital/agent-avatar'
import { orbitalSeedFor } from '../orbital/orbital-seed'
import { useShareDrag } from '../../hooks/useShareDrag'
import { Button, SegmentedControl, Switch } from '../ui'
import type { ShareContents, TrackedDirEntry } from '../../../shared/types/ipc.types'
import { ShareTableList } from './ShareTableList'

function flatten(entries: TrackedDirEntry[], out: TrackedDirEntry[] = []): TrackedDirEntry[] {
  for (const e of entries) {
    if (e.isDirectory) flatten(e.children ?? [], out)
    else out.push(e)
  }
  return out
}

function stem(file: TrackedDirEntry): string {
  return file.agentName ?? file.fileName.replace(/\.adf$/i, '')
}

/**
 * Share = send someone a copy of the file, the way you would a PDF. The
 * dialog shows the file to grab, a drawing of where it can go, and a save
 * button for the keyboard. History is left out unless the user picks it for
 * this copy, and then single tables can be left out. The full contents are behind a disclosure: the app enforces them,
 * so most people never need to read it.
 */
export function ShareAgentDialog() {
  const target = useAppStore((s) => s.shareDialogFilePath)
  const closeShareDialog = useAppStore((s) => s.closeShareDialog)
  return (
    <Dialog open={target !== null} onClose={closeShareDialog} title="Share" wide>
      {/* Mounted per open: the choice goes back to "Agent only" and a prepared copy is dropped. */}
      {target !== null && <ShareAgentBody key={target} target={target} />}
    </Dialog>
  )
}

const HISTORY = [
  'Chats, including cleared chats kept in the archive',
  'Inbox and outbox messages',
  'Tasks and logs',
]
const LINEAGE = 'The DID and signature of the agent it came from'

function ShareAgentBody({ target }: { target: string }) {
  const [contents, setContents] = useState<ShareContents>('agent')
  const [lineage, setLineage] = useState(true)
  /** Tables unticked under "With history"; kept, but not applied, while "Agent only" is on. */
  const [unticked, setUnticked] = useState<string[]>([])
  const omit = contents === 'full' ? unticked : []
  /** The last copy was asked to carry lineage and does not. */
  const [unsigned, setUnsigned] = useState(false)
  const filesByDir = useTrackedDirsStore((s) => s.filesByDir)
  const [saved, setSaved] = useState<string | null>(null)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const browser = useBrowserSessionControls()
  const compact = useCompactWebLayout()
  const shareFile = compact && browser?.shareFile
  const [prepared, setPrepared] = useState<File | null>(null)
  const [preparing, setPreparing] = useState(false)
  // Bumped when a choice changes, so a copy still being prepared is dropped.
  const prepareRun = useRef(0)
  const dropCopy = () => {
    prepareRun.current++
    setPrepared(null)
    setPreparing(false)
    setSaved(null)
    setSaveError(null)
    setUnsigned(false)
  }
  const chooseContents = (next: ShareContents) => {
    if (next === contents) return
    dropCopy()
    setContents(next)
  }
  const chooseLineage = (next: boolean) => {
    dropCopy()
    setLineage(next)
  }
  const chooseTables = (next: string[]) => {
    dropCopy()
    setUnticked(next)
  }
  const noteLineage = (signed: boolean) => setUnsigned(lineage && !signed)
  // Preparing a large snapshot can outlast iOS user activation. Offer the
  // actual share sheet on a fresh tap, and discard the copy on dismissal.
  const share = async (path: string) => {
    if (!shareFile) return
    const run = ++prepareRun.current
    const current = () => run === prepareRun.current
    setPreparing(true)
    setSaveError(null)
    try {
      if (prepared) {
        await navigator.share({ files: [prepared] })
        if (current()) setPrepared(null)
      } else {
        const copy = await shareFile(path, contents, lineage, omit)
        if (current()) { setPrepared(copy.file); noteLineage(copy.lineage) }
      }
    } catch (error) {
      if (!current() || (error instanceof Error && error.name === 'AbortError')) return
      setSaveError(!prepared && error instanceof Error ? error.message : 'Could not share this file. Use Download copy instead.')
    } finally { if (current()) setPreparing(false) }
  }

  const agents = useMemo(() => flatten(Object.values(filesByDir).flat()), [filesByDir])
  const featured = useMemo(() => agents.find((a) => a.filePath === target) ?? null, [agents, target])
  const others = useMemo(() => (featured ? agents.filter((a) => a.filePath !== featured.filePath) : agents), [agents, featured])

  // The list is this agent's. Another agent has the same built-in tables, not the same tables of its own.
  const omitFor = (filePath: string) => (filePath === target ? omit : omit.filter((table) => table.startsWith('adf_')))

  const saveCopy = async (filePath: string) => {
    setSaving(true)
    setSaved(null)
    setSaveError(null)
    setUnsigned(false)
    try {
      const r = await window.adfApi.saveShareCopy(filePath, contents, lineage, omitFor(filePath))
      if (r.success) {
        setSaved(r.filePath || (window.adfApi?.platform === 'web' ? 'your browser downloads' : 'a copy'))
        noteLineage(r.lineage === true)
      } else if (r.error) setSaveError(r.error)
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const name = featured ? stem(featured) : 'agent'
  const seed = featured ? orbitalSeedFor({ did: featured.did, filePath: featured.filePath }) : null
  const icon = featured ? agentAvatarEmoji(featured.icon, featured.agentId || featured.filePath) : null

  const busy = saving || preparing
  const full = contents === 'full'

  return (
    <div className="space-y-5">
      <p className="text-[13px] leading-relaxed text-[var(--adf-ui-text-muted)]">
        {shareFile ? 'Prepare a copy to send with another app, or download it to Files.' : window.adfApi?.platform === 'web' ? 'Download a copy, then send it in Messages, Mail, Slack, or another app. The agent here does not change.' : 'Drag the file into Messages, Mail, Slack, or a folder to send a copy. The agent here does not change.'}
      </p>

      <div className="flex flex-wrap items-center gap-x-5 gap-y-3">
        <Tooltip className="inline-flex" tip="Agent only leaves out chats, messages, tasks, logs and the archive. Memory and files are in both.">
          <SegmentedControl<ShareContents>
            value={contents}
            options={[
              // A save already running keeps its choice, so the two cannot disagree.
              { value: 'agent', label: 'Agent only', disabled: saving },
              { value: 'full', label: 'With history', disabled: saving },
            ]}
            onChange={chooseContents}
            ariaLabel="Copy contents"
            size="default"
          />
        </Tooltip>
        <Tooltip className="inline-flex" tip="Records which agent the copy came from, signed by that agent. The receiver can see this agent's DID.">
          <span className="inline-flex items-center gap-2 text-[12px] text-[var(--adf-ui-text)]">
            Lineage
            <Switch checked={lineage} onChange={chooseLineage} label="Lineage" disabled={saving} hideState />
          </span>
        </Tooltip>
      </div>

      {!compact && <ShareIllustration name={name} seed={seed} icon={icon} />}

      {featured ? (
        <div className={compact ? 'flex flex-col items-stretch gap-3' : 'flex items-center gap-3'}>
          <FileTile file={featured} contents={contents} lineage={lineage} omit={omit} onPrepared={noteLineage} seed={seed} icon={icon} />
          {shareFile ? <Button variant="primary" loading={busy} onClick={() => void share(featured.filePath)}>
            {prepared ? 'Share copy…' : 'Prepare to share'}
          </Button> : <div className="min-w-0 flex-1 text-[12px] text-[var(--adf-ui-text-subtle)]">
            {window.adfApi?.platform === 'web' ? 'Download this agent to share it.' : 'Drag to share.'}
          </div>}
          <Button size="compact" onClick={() => saveCopy(featured.filePath)} loading={busy}>
            {window.adfApi?.platform === 'web' ? 'Download copy' : 'Save copy…'}
          </Button>
        </div>
      ) : null}

      {others.length > 0 && (
        <div>
          {featured && (
            <div className="mb-1.5 text-[11px] font-medium uppercase tracking-wide text-[var(--adf-ui-text-subtle)]">
              Other agents
            </div>
          )}
          <div className="flex flex-wrap gap-2">
            {others.map((a) => (
              <SmallChip key={a.filePath} file={a} contents={contents} lineage={lineage} omit={omitFor(a.filePath)} onPrepared={noteLineage} disabled={busy} onSave={() => saveCopy(a.filePath)} />
            ))}
          </div>
        </div>
      )}
      {agents.length === 0 && (
        <p className="text-[12px] text-[var(--adf-ui-text-subtle)]">No agents.</p>
      )}

      {saved && <p className="text-[12px] text-[var(--adf-ui-text-muted)]">Saved to {saved}</p>}
      {unsigned && <p role="status" className="text-[12px] text-[var(--adf-ui-text-muted)]">The last copy has no lineage. This agent&apos;s key is locked or missing, or the ADF server is too old.</p>}
      {saveError && <p role="alert" className="text-[12px] text-[var(--adf-ui-danger)]">{saveError}</p>}

      <details className="group text-[12px]">
        <summary className="cursor-pointer select-none text-[var(--adf-ui-text-subtle)] hover:text-[var(--adf-ui-text)]">
          Copy contents{omit.length > 0 && ` · ${omit.length} left out`}
        </summary>
        {full && <ShareTableList filePath={target} unticked={unticked} onChange={chooseTables} disabled={saving} />}
        <div className="mt-2 grid grid-cols-1 gap-3 sm:grid-cols-2">
          <TravelColumn
            title="Included"
            tone="ok"
            items={[
              'Config and agent instructions',
              ...(full ? ['The tables ticked above'] : [
                'README, memory (mind.md) and files, including saved attachments',
                'Timers and local tables',
              ]),
              full ? 'Tool settings' : 'Lambdas, skills and tool settings',
              'Provider names and base URLs (no keys)',
              ...(lineage ? [LINEAGE] : []),
            ]}
          />
          <TravelColumn
            title="Left out"
            tone="muted"
            items={[
              ...(full ? [] : HISTORY),
              ...(omit.length > 0 ? ['The tables not ticked above'] : []),
              ...(lineage ? [] : [LINEAGE]),
              'Identity keys. The receiver claims a new identity',
              'Provider keys and sign-ins kept in app settings',
              'Credentials sealed to you, unless you set a share password; then they travel sealed and open only with it',
            ]}
          />
        </div>
      </details>
    </div>
  )
}

/** The draggable file, drawn like a document so it reads as "a file", not a button. */
function FileTile({ file, contents, lineage, omit, onPrepared, seed, icon }: { file: TrackedDirEntry; contents: ShareContents; lineage: boolean; omit: string[]; onPrepared: (lineage: boolean) => void; seed: string | null; icon: string | null }) {
  const drag = useShareDrag(file.filePath, contents, lineage, omit, onPrepared)
  return (
    <div
      {...drag}
      className="flex cursor-grab select-none items-center gap-3 rounded-xl border border-[var(--adf-ui-border)] bg-[var(--adf-ui-surface-raised)] py-2 pl-2 pr-4 hover:border-[var(--adf-ui-accent)] active:cursor-grabbing"
    >
      <DocGlyph seed={seed} icon={icon} size={40} />
      <div className="min-w-0">
        <div className="text-[13px] font-semibold text-[var(--adf-ui-text)]">{stem(file)}</div>
        <div className="font-mono text-[10.5px] text-[var(--adf-ui-text-subtle)]">{file.fileName}</div>
      </div>
    </div>
  )
}

function SmallChip({ file, contents, lineage, omit, onPrepared, disabled, onSave }: { file: TrackedDirEntry; contents: ShareContents; lineage: boolean; omit: string[]; onPrepared: (lineage: boolean) => void; disabled: boolean; onSave: () => void }) {
  const drag = useShareDrag(file.filePath, contents, lineage, omit, onPrepared)
  return (
    <div
      {...drag}
      className="flex cursor-grab select-none items-center gap-1.5 rounded-lg border border-[var(--adf-ui-border)] bg-[var(--adf-ui-surface-raised)] py-1 pl-1.5 pr-1 text-[12px] hover:border-[var(--adf-ui-accent)] active:cursor-grabbing"
    >
      <DocGlyph size={20} />
      <span className="font-medium text-[var(--adf-ui-text)]">{stem(file)}</span>
      <button
        type="button"
        draggable={false}
        disabled={disabled}
        onDragStart={(e) => { e.preventDefault(); e.stopPropagation() }}
        onClick={onSave}
        className="ml-1 rounded px-1.5 py-0.5 text-[11px] text-[var(--adf-ui-accent)] hover:bg-[var(--adf-ui-accent-subtle)] disabled:opacity-45"
      >
        Save…
      </button>
    </div>
  )
}

/** A document icon with the agent's orbital on it, in the app's accent. */
function DocGlyph({ seed, icon, size }: { seed?: string | null; icon?: string | null; size: number }) {
  const emoji = useAgentAvatarMode() === 'emoji'
  return (
    <span className="relative inline-flex shrink-0 items-center justify-center" style={{ width: size, height: size }} aria-hidden>
      <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" className="text-[var(--adf-ui-accent)]">
        <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" fill="color-mix(in srgb, var(--adf-ui-accent) 12%, transparent)" />
        <path d="M14 3v5h5" />
      </svg>
      {emoji && icon && (
        <span className="absolute" style={{ fontSize: size * 0.42, bottom: size * 0.14 }}>{icon}</span>
      )}
      {!emoji && seed && (
        <span className="absolute flex" style={{ bottom: size * 0.1 }}>
          <OrbitalAvatar seed={seed} size={Math.round(size * 0.5)} />
        </span>
      )}
    </span>
  )
}

/**
 * The gesture, drawn: the file on the left, a dashed path, a chat window on
 * the right with the file arriving as an attachment. Generic chat, no brand.
 */
function ShareIllustration({ name, seed, icon }: { name: string; seed: string | null; icon: string | null }) {
  const label = `${name}.adf`
  return (
    <div className="relative overflow-hidden rounded-xl border border-[var(--adf-ui-border)] bg-[var(--adf-ui-canvas)] px-6 py-5" aria-hidden>
      <div className="flex items-center gap-4">
        {/* the file */}
        <div className="flex w-24 shrink-0 flex-col items-center gap-1.5">
          <DocGlyph seed={seed} icon={icon} size={52} />
          <span className="max-w-full truncate font-mono text-[10.5px] text-[var(--adf-ui-text-muted)]">{label}</span>
        </div>

        {/* the path */}
        <svg className="h-10 flex-1 text-[var(--adf-ui-text-subtle)]" viewBox="0 0 160 40" fill="none" preserveAspectRatio="none">
          <path d="M4 32 C 50 32, 70 8, 150 8" stroke="currentColor" strokeWidth="1.5" strokeDasharray="4 5" strokeLinecap="round" />
          <path d="M143 3 l8 5 -8 5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>

        {/* the chat window */}
        <div className="w-56 shrink-0 overflow-hidden rounded-lg border border-[var(--adf-ui-border)] bg-[var(--adf-ui-surface)] shadow-sm">
          <div className="flex items-center gap-1.5 border-b border-[var(--adf-ui-separator)] px-2.5 py-1.5">
            <span className="h-2 w-2 rounded-full bg-[#ff5f57]" />
            <span className="h-2 w-2 rounded-full bg-[#febc2e]" />
            <span className="h-2 w-2 rounded-full bg-[#28c840]" />
            <span className="ml-2 h-2 w-16 rounded bg-[var(--adf-ui-separator)]" />
          </div>
          <div className="space-y-1.5 px-2.5 py-2.5">
            <div className="h-5 w-28 rounded-2xl rounded-bl-sm bg-[var(--adf-ui-separator)]" />
            <div className="ml-auto flex w-fit items-center gap-1.5 rounded-2xl rounded-br-sm bg-[var(--adf-ui-accent)] px-2 py-1 text-[10.5px] font-medium text-[var(--adf-ui-on-accent)]">
              <DocGlyph size={14} />
              <span className="max-w-[110px] truncate">{label}</span>
            </div>
            <div className="h-5 w-20 rounded-2xl rounded-bl-sm bg-[var(--adf-ui-separator)]" />
          </div>
        </div>
      </div>
    </div>
  )
}

function TravelColumn({ title, items, tone }: { title: string; items: string[]; tone: 'ok' | 'muted' }) {
  return (
    <div className="rounded-[var(--adf-ui-control-radius)] border border-[var(--adf-ui-border)] bg-[var(--adf-ui-canvas)] p-3">
      <div className={`mb-1.5 text-[11px] font-medium uppercase tracking-wide ${tone === 'ok' ? 'text-green-600 dark:text-green-400' : 'text-[var(--adf-ui-text-subtle)]'}`}>
        {title}
      </div>
      <ul className="space-y-1 text-[12px] text-[var(--adf-ui-text-muted)]">
        {items.map((item) => (
          <li key={item} className="flex gap-1.5">
            <span aria-hidden>{tone === 'ok' ? '✓' : '–'}</span>
            <span>{item}</span>
          </li>
        ))}
      </ul>
    </div>
  )
}
