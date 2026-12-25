import { existsSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { IPC } from '../../src/shared/constants/ipc-channels'
import { capture, until } from './harness/backend'
import { daemonBackend } from './harness/daemon-backend'
import { DAEMON_BUNDLE } from './harness/daemon-child'
import { runScenario } from './harness/scenario'

/**
 * The daemon Studio started dies under a
 * connected Studio (taskkill, as a crash or a Defender kill). Studio tells
 * the exit from a dropped connection by the daemon's pid, says so in one
 * notice, starts the daemon again by itself through its own connector
 * (localDaemonConnector → DaemonProcessController.ensure against the built
 * bundle, fake compute), re-holds the open file, starts the agents that
 * were running again, and says so.
 */

describe.skipIf(!existsSync(DAEMON_BUNDLE))('daemon mode: the daemon Studio started exits', () => {
  it('is started again once, by Studio, visibly; the open file is re-held and the agents run again', async () => {
    const t = capture(daemonBackend({ revivable: true }))
    await runScenario({
      name: 'daemon-respawn',
      description: 'Kill the daemon with agent-1 open and running and agent-2 in the background.',
      fixtures: [{ name: 'agent-1' }, { name: 'agent-2' }],
      quietMs: 0,
      async run(ctx) {
        const { handle, electron, daemonPid, killDaemon } = t.booted()
        const one = ctx.agent('agent-1').filePath
        const two = ctx.agent('agent-2').filePath
        expect(await ctx.invoke(IPC.FILE_OPEN, { filePath: one })).toMatchObject({ success: true })
        expect(await ctx.invoke(IPC.AGENT_START, { filePath: one })).toMatchObject({ success: true })
        expect(await ctx.invoke(IPC.BACKGROUND_AGENT_START, { filePath: two })).toEqual({ success: true })
        await until(() => handle.bridge.runningAgents().length === 2, 'both agents in the bridge', 30_000)
        const firstPid = daemonPid()!
        expect(handle.status()).toMatchObject({ connection: 'connected', pid: firstPid, startedBy: 'studio' })

        await killDaemon()
        const notices = () => electron.localCalls.filter((c) => c.api === 'Notification.show').map((c) => (c.args[0] as { body?: string }).body ?? '')
        const respawned = () => notices().find((n) => n.startsWith('Studio started the ADF daemon again'))
        await until(() => notices().includes(`The ADF daemon (pid ${firstPid}) exited; agents are stopped. Studio is starting it again.`), 'the exit notice', 30_000)
        await until(() => !!respawned(), 'the respawn notice', 120_000)
        const secondPid = daemonPid()!
        expect(secondPid).not.toBe(firstPid)
        expect(respawned()).toBe(`Studio started the ADF daemon again (pid ${secondPid}). Agents running again: 2 of 2.`)
        // No dialog: the respawn was Studio's own, announced by notices.
        expect(electron.localCalls.filter((c) => c.api === 'dialog.showMessageBox')).toEqual([])
        expect(handle.status()).toMatchObject({ connection: 'connected', pid: secondPid, startedBy: 'studio', how: 'spawned' })

        // The open file is held again (re-held on the new daemon's session) and its agent runs.
        expect(await ctx.invoke(IPC.FILE_GET_CURRENT)).toEqual({ filePath: one, agentRunning: true })
        expect(await ctx.invoke(IPC.AGENT_STATUS)).toMatchObject({ running: true })
        const background = await ctx.invoke<{ agents: Array<{ filePath: string }> }>(IPC.BACKGROUND_AGENT_STATUS)
        expect(background.agents.map((a) => a.filePath)).toEqual([two])
        // It answers a chat: the new daemon runs it.
        expect(await ctx.invoke(IPC.AGENT_INVOKE, { userMessage: 'Hello again.', filePath: one })).toEqual({ success: true })
      },
    }, t.backend, { tolerant: true })
  }, 300_000)
})
