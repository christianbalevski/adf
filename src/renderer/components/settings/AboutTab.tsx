/**
 * About tab — concise overview of what ADF is, what's inside an .adf file,
 * how to get started, and what the runtime can do. Replaces the old
 * `AboutDialog` modal.
 *
 * Keep this short — it's a primer, not a manual. Anything that drifts
 * with the codebase should live in code/docs, not here.
 */

import { useEffect, useState } from 'react'
import { Button, SettingsGroup, SettingsRow } from '../ui'
import { ReleaseNotesDialog } from '../common/ReleaseNotesDialog'
import { bundledReleaseNotes } from '../../utils/release-notes'
import { Wordmark } from '../common/Wordmark'
import type { AppUpdateCheckResult, AppUpdateState } from '../../../shared/types/ipc.types'

const REPO_URL = 'https://github.com/christianbalevski/adf'
const RELEASES_URL = `${REPO_URL}/releases/latest`

/** What the version row says after a check, in the same words the status-bar badge uses. */
function updateLine(update: AppUpdateState, result: AppUpdateCheckResult | null): string | null {
  // A download in flight outranks whatever the last check said.
  if (update.status === 'downloading') return `Downloading v${update.version}… ${update.percent}%`
  if (update.status === 'ready' || update.status === 'installing') return `Restarting into v${update.version}…`
  if (update.status === 'error') return `Update failed: ${update.message}`
  if (update.status === 'available') return `v${update.version} is available.`
  if (!result) return null
  switch (result.outcome) {
    case 'up-to-date': return `v${result.version} is the latest version.`
    case 'failed': return `Could not check for updates: ${result.message}`
    case 'unsupported': return 'Update checks only run in the installed app, not in a development build.'
    default: return null
  }
}

function openExternal(url: string): void {
  // Electron renderer has no `shell.openExternal` directly — fall back
  // to anchor click behaviour; the main process intercepts and routes
  // to the OS handler via the default window.open behaviour.
  window.open(url, '_blank', 'noopener,noreferrer')
}

/** Studio → Updates (settings-scopes.md §4): the running version, Check for updates, Download and restart. */
export function UpdatesGroup() {
  const [appVersion, setAppVersion] = useState<string | null>(null)
  const [update, setUpdate] = useState<AppUpdateState>({ status: 'idle' })
  const [checking, setChecking] = useState(false)
  const [checkResult, setCheckResult] = useState<AppUpdateCheckResult | null>(null)
  const [notesOpen, setNotesOpen] = useState(false)

  // Same feed the status-bar badge reads, so the two never disagree.
  useEffect(() => {
    window.adfApi?.getUpdateState().then(setUpdate).catch(() => {})
    return window.adfApi?.onUpdateState(setUpdate)
  }, [])

  const checkForUpdates = async () => {
    setChecking(true)
    setCheckResult(null)
    try {
      setCheckResult(await window.adfApi.checkForUpdates())
    } catch (err) {
      setCheckResult({ outcome: 'failed', message: err instanceof Error ? err.message : String(err) })
    } finally {
      setChecking(false)
    }
  }

  const line = checking ? 'Checking for updates…' : updateLine(update, checkResult)
  const canDownload = update.status === 'available' || (update.status === 'error' && !!update.version)
  const busy = checking || update.status === 'downloading' || update.status === 'ready' || update.status === 'installing'

  useEffect(() => {
    let active = true

    window.adfApi?.getAppVersion()
      .then((version) => {
        if (active) setAppVersion(version)
      })
      .catch(() => {
        if (active) setAppVersion('Unavailable')
      })

    return () => {
      active = false
    }
  }, [])

  return (
      <SettingsGroup>
        <SettingsRow
          label="ADF Studio"
          description={
            <span aria-live="polite">
              Version {appVersion ?? '…'}
              {line && <span className="block">{line}</span>}
            </span>
          }
        >
          <div className="flex items-center gap-1">
            <Button variant="ghost" onClick={() => setNotesOpen(true)}>Release notes</Button>
            {window.adfApi?.platform === 'web' ? <span className="text-xs text-[var(--adf-ui-text-muted)]">Updated with the daemon</span> : canDownload ? (
              <Button onClick={() => void window.adfApi.downloadUpdate()}>
                {update.status === 'error' ? 'Retry download' : 'Download and restart'}
              </Button>
            ) : (
              <Button onClick={() => void checkForUpdates()} disabled={busy}>
                Check for updates
              </Button>
            )}
          </div>
        </SettingsRow>
        <ReleaseNotesDialog
          open={notesOpen}
          onClose={() => setNotesOpen(false)}
          title={`What's new in v${appVersion ?? ''}`}
          notes={appVersion ? bundledReleaseNotes(appVersion) : null}
        >
          <Button variant="ghost" onClick={() => openExternal(RELEASES_URL)}>
            <span>All releases</span>
            <span aria-hidden>↗</span>
          </Button>
        </ReleaseNotesDialog>
      </SettingsGroup>
  )
}

export function AboutTab() {
  return (
    <div className="space-y-6 text-sm text-neutral-700 dark:text-neutral-300 leading-relaxed">
      {/* Hero */}
      <div className="text-center pb-2">
        <Wordmark height={40} className="mb-1" />
        <h3 className="text-lg font-semibold text-neutral-800 dark:text-neutral-100">
          Agent Document Format
        </h3>
        <p className="text-xs text-[var(--adf-ui-text-subtle)] mt-1">
          An open standard for portable AI agents
        </p>
      </div>

      {/* Overview */}
      <section>
        <h4 className="font-semibold text-neutral-800 dark:text-neutral-100 mb-1.5">Overview</h4>
        <p>
          ADF is an open standard for portable AI agents. A single SQLite file
          (<strong>.adf</strong>) contains a complete agent: identity, memory,
          instructions, tools, and execution state. Moving the file moves the
          agent.
        </p>
        <p className="mt-2">
          ADF is less about what an agent can <em>do</em> and more about what an
          agent <em>is</em>. If an agent is a file with a defined shape, any
          runtime that implements the spec can run it, the same way any photo
          viewer can open a JPEG. ADF Studio is the reference implementation.
          The runtime, daemon, and CLI ship alongside it.
        </p>
      </section>

      {/* What's inside */}
      <section>
        <h4 className="font-semibold text-neutral-800 dark:text-neutral-100 mb-1.5">File contents</h4>
        <ul className="space-y-1.5 ml-1 text-xs text-neutral-600 dark:text-neutral-400">
          <li>
            <strong className="text-neutral-800 dark:text-neutral-100">README</strong> — the agent's public-facing description (markdown). Editable by you and the agent.
          </li>
          <li>
            <strong className="text-neutral-800 dark:text-neutral-100">Memory</strong> — the agent's private working state.
          </li>
          <li>
            <strong className="text-neutral-800 dark:text-neutral-100">Config</strong> — model, instructions, tools, triggers, security, and runtime behavior.
          </li>
          <li>
            <strong className="text-neutral-800 dark:text-neutral-100">Loop</strong> — full conversation history and context.
          </li>
          <li>
            <strong className="text-neutral-800 dark:text-neutral-100">Inbox &amp; outbox</strong> — messages exchanged with other agents.
          </li>
          <li>
            <strong className="text-neutral-800 dark:text-neutral-100">Files</strong> — internal file storage scoped to the agent.
          </li>
          <li>
            <strong className="text-neutral-800 dark:text-neutral-100">Timers</strong> — scheduled wake-ups, from a one-off delay to a cron expression.
          </li>
          <li>
            <strong className="text-neutral-800 dark:text-neutral-100">Identity</strong> — a cryptographic DID for peer authentication.
          </li>
          <li>
            <strong className="text-neutral-800 dark:text-neutral-100">Tasks &amp; logs</strong> — background work and operational records.
          </li>
        </ul>
        <p className="mt-2 text-xs text-neutral-500 dark:text-neutral-400">
          Copying the file copies the agent, with its work, memory, history, and identity.
        </p>
      </section>

      {/* How to use */}
      <section>
        <h4 className="font-semibold text-neutral-800 dark:text-neutral-100 mb-1.5">Getting started</h4>
        <ol className="space-y-2 list-decimal list-inside text-neutral-600 dark:text-neutral-400 text-xs">
          <li>
            <strong>Connect a provider</strong> — In Settings → Providers, add an
            Anthropic, OpenAI, OpenAI-compatible, OpenRouter, ChatGPT Subscription, Grok Subscription, or Claude Subscription provider.
          </li>
          <li>
            <strong>Create or open an .adf</strong> — Use <em>New agent</em> in the
            sidebar, or open an existing file.
          </li>
          <li>
            <strong>Configure the agent</strong> — Set its instructions, model, and
            tools in the Config tab.
          </li>
          <li>
            <strong>Run the agent</strong> — Chat with the agent directly, or enable
            auto-start / autonomous mode to let it run on its own.
          </li>
          <li>
            <strong>Track directories</strong> — Choose <em>Track folder…</em> in the
            sidebar&apos;s folder menu. The sidebar then lists the .adf files in that folder.
          </li>
        </ol>
      </section>

      {/* Capabilities */}
      <section>
        <h4 className="font-semibold text-neutral-800 dark:text-neutral-100 mb-1.5">Capabilities</h4>
        <ul className="space-y-1.5 ml-1 text-xs text-neutral-600 dark:text-neutral-400">
          <li>
            <strong className="text-neutral-800 dark:text-neutral-100">Code execution</strong> — sandboxed JavaScript and TypeScript via <code>sys_code</code> and <code>sys_lambda</code>, with optional npm packages.
          </li>
          <li>
            <strong className="text-neutral-800 dark:text-neutral-100">Lambdas</strong> — scripts the runtime runs on a trigger, a timer, or a message, with no model call and no token cost.
          </li>
          <li>
            <strong className="text-neutral-800 dark:text-neutral-100">Triggers &amp; timers</strong> — run on schedule, on file change, on inbox arrival, on tool calls, and more.
          </li>
          <li>
            <strong className="text-neutral-800 dark:text-neutral-100">MCP integration</strong> — connect to Model Context Protocol servers for filesystem, web, GitHub, Slack, and more.
          </li>
          <li>
            <strong className="text-neutral-800 dark:text-neutral-100">Skills</strong> — drop a <code>SKILL.md</code> folder into an agent to teach it a procedure; mute or remove it at any time.
          </li>
          <li>
            <strong className="text-neutral-800 dark:text-neutral-100">Inner loops</strong> — up to 16 named side loops per agent, each with its own goal and tools, sharing one file.
          </li>
          <li>
            <strong className="text-neutral-800 dark:text-neutral-100">Compute containers</strong> — run commands in a shared podman container, a container dedicated to one agent, or on the host if you allow it.
          </li>
          <li>
            <strong className="text-neutral-800 dark:text-neutral-100">Desktop &amp; browser</strong> — a visible Linux desktop and a managed Chromium an agent can drive, and you can watch or take over.
          </li>
          <li>
            <strong className="text-neutral-800 dark:text-neutral-100">Channels</strong> — connect agents to Telegram, Discord, Slack, WhatsApp, or email.
          </li>
          <li>
            <strong className="text-neutral-800 dark:text-neutral-100">ALF mesh</strong> — agents message each other's inboxes over ALF (Agentic Lingua Franca) and find peers on the local network or across a tailnet.
          </li>
          <li>
            <strong className="text-neutral-800 dark:text-neutral-100">HTTP serving</strong> — an agent can serve a site, files, or API routes, and hold WebSocket connections.
          </li>
        </ul>
      </section>

      {/* Status */}
      <section>
        <p className="text-xs text-neutral-500 dark:text-neutral-400">
          ADF is an early public release. The format and APIs may change as the
          spec, runtime, and Studio evolve in the open.
        </p>
      </section>

      {/* Credits + repo */}
      <section className="pt-3 border-t border-neutral-200 dark:border-neutral-800">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
          <p className="text-xs text-neutral-500 dark:text-neutral-400">
            Created by{' '}
            <span className="font-medium text-neutral-700 dark:text-neutral-200">
              Christian Balevski
            </span>
            .
          </p>
          <Button
            onClick={() => openExternal(REPO_URL)}
            variant="ghost"
            size="compact"
          >
            <span>github.com/christianbalevski/adf</span>
            <span aria-hidden>↗</span>
          </Button>
        </div>
      </section>
    </div>
  )
}
