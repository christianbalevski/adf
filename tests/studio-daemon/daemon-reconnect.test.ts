import { existsSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { IPC } from '../../src/shared/constants/ipc-channels'
import { capture, until } from './harness/backend'
import { helpMenu, pushed } from './harness/checks'
import { daemonBackend } from './harness/daemon-backend'
import { DAEMON_BUNDLE } from './harness/daemon-child'
import { runScenario } from './harness/scenario'

/**
 * The daemon dies under a connected Studio
 * (a crash, a Defender kill), Studio shows that the backend is not
 * connected, calls fail visibly, and when a daemon answers again Studio
 * reconnects by itself, says so, and resyncs (D6: the new daemon run is a
 * new epoch, so the client stream reports `stream.gap`).
 *
 * The daemon child is killed with taskkill, never stopped gracefully.
 */

const CONNECTED_MENU = ['Keyboard Shortcuts', 'ADF Studio Documentation', '-', 'Open Daemon Log']

describe.skipIf(!existsSync(DAEMON_BUNDLE))('daemon mode: backend not connected, reconnect, resync', () => {
  it('shows the disconnected state, fails calls visibly, reconnects to a restarted daemon and resyncs', async () => {
    const t = capture(daemonBackend())
    const { run } = await runScenario({
      name: 'daemon-reconnect',
      description: 'Kill the daemon under an open, running agent-1 and start it again.',
      fixtures: [{ name: 'agent-1' }],
      settings: (env) => ({ trackedDirectories: [env.agentsDir] }),
      quietMs: 0,
      async run(ctx) {
        const { handle, electron, killDaemon, restartDaemon } = t.booted()
        const { filePath } = ctx.agent('agent-1')
        const helpLabels = () => helpMenu({ local: electron.localCalls }).map((i) => i.label ?? '-')
        ctx.setDialogs({ showMessageBox: (options) => ({ response: Math.max(0, ((options as { buttons?: string[] }).buttons ?? []).indexOf('Dismiss')) }) })
        expect(await ctx.invoke(IPC.FILE_OPEN, { filePath })).toMatchObject({ success: true })
        expect(await ctx.invoke(IPC.AGENT_START, { filePath })).toMatchObject({ success: true })
        expect(handle.connection.state.state).toBe('connected')
        expect(helpLabels()).toEqual(CONNECTED_MENU)

        await killDaemon()
        await until(() => helpLabels().includes('Reconnect to the ADF Daemon'), 'the Help menu status line', 20_000)
        expect(helpLabels().find((l) => /^ADF daemon: (not connected|exited)/.test(l))).toBeTruthy()
        // The daemon's pid is gone: an exit, not a lost connection. This harness connector cannot start a daemon, so no Start button.
        await until(() => electron.localCalls.some((c) =>
          c.api === 'dialog.showMessageBox' && /^The ADF daemon \(pid \d+\) exited; agents are stopped\.$/.test((c.args[0] as { message?: string }).message ?? '')), 'the exit dialog')
        expect(helpLabels().find((l) => l.startsWith('ADF daemon: exited (pid '))).toBeTruthy()
        await ctx.invoke(IPC.SETTINGS_GET) // rejects; checked below
        // A chat sent now is refused and answered: the
        // renderer shows the answer (an error row, or "Not sent" in the queue); no synthetic turn end.
        const chatFrom = electron.pushes.length
        expect(await ctx.refused(IPC.AGENT_INVOKE, { userMessage: 'Are you there?', filePath })).toEqual({ success: false, error: expect.stringMatching(/Cannot reach daemon/) })
        expect(electron.pushes.slice(chatFrom).filter((p) => p.channel === IPC.AGENT_EVENT)).toEqual([])

        const pushesBefore = electron.pushes.length
        await restartDaemon()
        await until(() => handle.connection.state.state === 'connected', 'the reconnect', 30_000)
        const resync = (channel: string) => electron.pushes.slice(pushesBefore).find((p) => p.channel === channel)?.args[0]
        await until(() => !!resync(IPC.APPROVALS_CHANGED) && !!resync(IPC.TRACKED_DIRS_CHANGED), 'the resync pushes', 20_000)
        expect(resync(IPC.TRACKED_DIRS_CHANGED)).toEqual({ dirPath: ctx.env.agentsDir })
        expect(resync(IPC.APPROVALS_CHANGED)).toEqual({ pending: [], history: [] })
        expect(electron.localCalls.filter((c) => c.api === 'Notification.show').map((c) => (c.args[0] as { body?: string }).body))
          .toContain('Reconnected to the ADF daemon.')
        expect(helpLabels()).toEqual(CONNECTED_MENU)
        expect(await ctx.invoke(IPC.AGENT_STATUS)).toEqual({ running: false, state: 'stopped' })
        // The session kept the open file across the daemon's restart.
        expect(await ctx.invoke(IPC.FILE_GET_CURRENT)).toEqual({ filePath, agentRunning: false })
      },
    }, t.backend, { tolerant: true })
    expect(run.steps.filter((s) => s.kind === 'invoke-error'))
      .toMatchObject([{ channel: IPC.SETTINGS_GET, error: { message: expect.stringMatching(/Cannot reach daemon/) } }])
  }, 180_000)

  it('a stream dropped in the middle of a streamed turn resumes it exactly: the chat ends as it would have', async () => {
    const t = capture(daemonBackend())
    await runScenario({
      name: 'daemon-reconnect-turn',
      description: 'Drop the client stream while agent-1 answers.',
      fixtures: [{ name: 'agent-1' }],
      quietMs: 0,
      llm: (req) => {
        if (req.isPreflight) return { text: 'ok' }
        if (req.last?.role === 'tool') return { text: 'Wrote note.md.' }
        return { toolCalls: [{ name: 'fs_write', arguments: { mode: 'write', path: 'note.md', content: 'hello from agent-1' } }] }
      },
      async run(ctx) {
        const { handle } = t.booted()
        const { filePath } = ctx.agent('agent-1')
        await ctx.invoke(IPC.FILE_OPEN, { filePath })
        expect(await ctx.invoke(IPC.AGENT_START, { filePath, hasUserMessage: true })).toMatchObject({ success: true })
        const turn = ctx.invoke(IPC.AGENT_INVOKE, { userMessage: 'Write a note.', filePath })
        // The reply streams in slices 200 ms apart: drop the stream once it is under way.
        await ctx.waitForPush(IPC.AGENT_EVENT, 'the turn to start', (e) => (e as { type?: string })?.type === 'state_changed')
        handle.reconnect()
        expect(await turn).toEqual({ success: true })
        const chat = await ctx.invoke<{ chatHistory: { uiLog: unknown[] } }>(IPC.DOC_GET_CHAT, {})
        expect(JSON.stringify(chat.chatHistory.uiLog)).toContain('Wrote note.md.')
        expect(await ctx.invoke(IPC.DOC_READ_INTERNAL_FILE, { path: 'note.md', binaryContent: false })).toMatchObject({ content: 'hello from agent-1', binary: false })
      },
    }, t.backend, { tolerant: true })
  }, 180_000)

  it('a stream that loses frames mid-turn gets the D6 resync set and ends with the daemon\'s chat', async () => {
    // The tool call's input is over the client stream's 4 Mi-character frame
    // limit: the focused session gets `stream.gap` (oversized) instead of
    // that tool_call_start, in the middle of the turn.
    const big = 'x'.repeat(4_300_000)
    type Event = { type: string; payload: { uiLog?: unknown[] }; loop?: string }
    const t = capture(daemonBackend())
    const { run } = await runScenario({
      name: 'daemon-reconnect-gap',
      description: 'A tool call too large for one frame of the client stream.',
      fixtures: [{ name: 'agent-1' }],
      settings: (env) => ({ trackedDirectories: [env.agentsDir] }),
      quietMs: 0,
      llm: (req) => {
        if (req.isPreflight) return { text: 'ok' }
        if (req.last?.role === 'tool') return { text: 'Wrote big.md.' }
        return { toolCalls: [{ name: 'fs_write', arguments: { mode: 'write', path: 'big.md', content: big } }] }
      },
      async run(ctx) {
        const { electron } = t.booted()
        const { filePath } = ctx.agent('agent-1')
        await ctx.invoke(IPC.FILE_OPEN, { filePath })
        expect(await ctx.invoke(IPC.AGENT_START, { filePath, hasUserMessage: true })).toMatchObject({ success: true })
        const before = electron.pushes.length
        expect(await ctx.invoke(IPC.AGENT_INVOKE, { userMessage: 'Write a big note.', filePath })).toEqual({ success: true })
        const after = () => electron.pushes.slice(before)
        await until(() => [IPC.DOC_AGENT_CONFIG_CHANGED, IPC.TRACKED_DIRS_CHANGED, IPC.APPROVALS_CHANGED].every((channel) => after().some((p) => p.channel === channel)), 'the resync set', 20_000)
        // The turn was still running at the resync: the chat is repainted once it settles, as the daemon has it.
        const repaints = () => after().filter((p) => p.channel === IPC.AGENT_EVENT).map((p) => p.args[0] as Event).filter((e) => e.type === 'chat_updated' && !e.loop)
        await until(() => repaints().length > 0, 'the chat repaint after the turn', 20_000)
        const { chatHistory: { uiLog } } = await ctx.invoke<{ chatHistory: { uiLog: unknown[] } }>(IPC.DOC_GET_CHAT, {})
        expect(repaints().at(-1)!.payload.uiLog).toEqual(uiLog)
        expect(JSON.stringify(uiLog)).toContain('Wrote big.md.')
        expect(JSON.stringify(uiLog)).toContain('fs_write')
        expect((await ctx.invoke<{ content: string }>(IPC.DOC_READ_INTERNAL_FILE, { path: 'big.md', binaryContent: false })).content.length).toBe(big.length)
      },
    }, t.backend, { tolerant: true })
    // The lost tool_call_start never arrived.
    expect(pushed<Event>(run, IPC.AGENT_EVENT).some((e) => e.type === 'tool_call_start')).toBe(false)
  }, 240_000)
})
