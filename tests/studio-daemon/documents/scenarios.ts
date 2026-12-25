import { dirname, join } from 'node:path'
import { expect } from 'vitest'
import { IPC } from '../../../src/shared/constants/ipc-channels'
import { agentEvents, backgroundEvents, hashOf, pushed, pushedDuring, rows, storedChat, storedConfig, storedFiles, storedKeys } from '../harness/checks'
import { IDENTITY } from '../harness/fixtures'
import { chatLines, inBatch, openAgent, readChat } from '../harness/renderer'
import { waitForFinishedNotice, type Scenario } from '../harness/scenario'

/**
 * Files, documents, agent runtime, review and templates, each the renderer's
 * own call sequence for the flow (preload `window.adfApi` → channel),
 * including the reads the renderer makes after it.
 */

export const switchWithBackgroundScenario: Scenario = {
  name: 'switch-with-background',
  description:
    'Start agent-2, switch to agent-1 while agent-2 runs in the background, chat with agent-2 from the background, then switch back to it (re-attach) and stop it.',
  fixtures: [{ name: 'agent-1' }, { name: 'agent-2' }],
  quietMs: 1000,
  backgroundStreamsOnly: true,
  llm: (req) => (req.isPreflight ? { text: 'ok' } : { text: 'Background reply.' }),
  async run(ctx) {
    const agent1 = ctx.agent('agent-1').filePath
    const agent2 = ctx.agent('agent-2').filePath
    await openAgent(ctx, agent2)
    const started = await ctx.invoke<{ sessionId: string }>(IPC.AGENT_START, { filePath: agent2, hasUserMessage: false })
    await openAgent(ctx, agent1)
    await ctx.waitForPush(IPC.BACKGROUND_AGENT_EVENT_BATCH, 'agent-2 listed in the background', inBatch('agent_started', agent2))
    expect(await ctx.invoke(IPC.BACKGROUND_AGENT_STATUS)).toMatchObject({ agents: [{ filePath: agent2, handle: 'agent-2', state: 'idle', activeLoops: 0 }], starting: [] })
    // The open agent's status, not that of the one running in the background.
    expect(await ctx.invoke(IPC.AGENT_STATUS)).toMatchObject({ running: false, state: 'stopped' })
    expect(await ctx.invoke(IPC.FILE_CHECK_REVIEW)).toMatchObject({ needsReview: false })
    await ctx.invoke(IPC.AGENT_INVOKE, { userMessage: 'Hello from the fleet bar.', filePath: agent2 })
    await ctx.waitForPush(IPC.BACKGROUND_AGENT_EVENT_BATCH, 'agent-2 turn complete', inBatch('turn_complete', agent2))
    await waitForFinishedNotice(ctx, agent2, 'Background reply.')
    const chat = [['user', 'Hello from the fleet bar.'], ['context', 'system_prompt'], ['text', 'Background reply.']]
    const reopened = await openAgent(ctx, agent2)
    expect(reopened.agentWasRunning).toBe(true)
    expect(chatLines(reopened.batch!.chat.uiLog)).toEqual(chat)
    // The same running agent, not a new start.
    expect(await ctx.invoke(IPC.AGENT_START)).toMatchObject({ sessionId: started.sessionId, agentState: 'idle', loopStates: {}, pendingApprovals: [], pendingAsks: [] })
    expect(await readChat(ctx)).toEqual(chat)
    expect(await ctx.invoke(IPC.AGENT_STATUS)).toMatchObject({ running: true, state: 'idle' })
    await ctx.invoke(IPC.AGENT_STOP)
    expect(await ctx.invoke(IPC.BACKGROUND_AGENT_STATUS)).toMatchObject({ agents: [], starting: [] })
  },
  check(run) {
    // The background agent's turn never shows as the open agent's.
    expect(agentEvents(run)).toEqual([])
    expect(backgroundEvents(run)).toEqual([
      'agent-2 started idle', 'agent-2 state active', 'agent-2 usage estimate', 'agent-2 usage',
      'agent-2 turn "Background reply."', 'agent-2 state idle', 'agent-2 stopped',
    ])
    expect(storedChat(run, 'agent-1')).toEqual([])
    expect(storedChat(run, 'agent-2')).toEqual(['user "Hello from the fleet bar."', 'user [system_prompt]', 'assistant "Background reply."'])
  },
}

export const passwordUnlockScenario: Scenario = {
  name: 'password-unlock',
  description: 'Open agent-1, protected by a legacy file password: the open asks for it, the unlock opens the file, then the agent starts and stops.',
  fixtures: [{ name: 'agent-1', legacyPassword: 'legacy-pw-2' }],
  quietMs: 1000,
  async run(ctx) {
    const { filePath } = ctx.agent('agent-1')
    expect(await openAgent(ctx, filePath)).toMatchObject({ needsPassword: true })
    expect(await ctx.refused(IPC.IDENTITY_PASSWORD_UNLOCK, { password: 'wrong-password' })).toMatchObject({ error: 'Wrong password' })
    expect(await ctx.invoke(IPC.IDENTITY_PASSWORD_UNLOCK, { password: 'legacy-pw-2' })).toMatchObject({ converted: true })
    // PasswordDialog → completeFileOpen: contents, then the review check.
    expect(await ctx.invoke(IPC.DOC_GET_BATCH)).toMatchObject({ agentConfig: { name: 'agent-1' }, document: expect.stringContaining('# agent-1') })
    expect(await ctx.invoke(IPC.FILE_CHECK_REVIEW)).toMatchObject({ needsReview: false })
    expect(await ctx.invoke(IPC.AGENT_START, { filePath, hasUserMessage: false })).toMatchObject({ agentState: 'idle' })
    expect(await ctx.invoke(IPC.AGENT_STATUS)).toMatchObject({ running: true, state: 'idle' })
    await ctx.invoke(IPC.AGENT_STOP)
  },
  check(run) {
    expect(storedKeys(run, 'agent-1')).toMatchObject({ 'app:token': 'env:credentials', 'crypto:signing:private_key': 'env:identity' })
  },
}

export const configDuringStartScenario: Scenario = {
  name: 'config-during-start',
  description: 'Open agent-1 and save a config edit while its start is in flight: the running agent and the file keep the edit.',
  fixtures: [{ name: 'agent-1' }],
  quietMs: 1000,
  async run(ctx) {
    const { filePath } = ctx.agent('agent-1')
    await openAgent(ctx, filePath)
    const config = await ctx.invoke<Record<string, unknown>>(IPC.DOC_GET_AGENT_CONFIG)
    const starting = ctx.invoke(IPC.AGENT_START, { filePath, hasUserMessage: false })
    await ctx.invoke(IPC.DOC_SET_AGENT_CONFIG, { ...config, description: 'Edited while starting.' })
    await starting
    expect(await ctx.invoke(IPC.DOC_GET_AGENT_CONFIG)).toMatchObject({ description: 'Edited while starting.' })
    expect(await ctx.invoke(IPC.AGENT_STATUS)).toMatchObject({ running: true, state: 'idle' })
    await ctx.invoke(IPC.AGENT_STOP)
    expect(await ctx.invoke(IPC.DOC_GET_AGENT_CONFIG)).toMatchObject({ name: 'agent-1', description: 'Edited while starting.', model: config.model })
  },
  check(run) {
    expect(storedConfig(run, 'agent-1')).toMatchObject({ name: 'agent-1', description: 'Edited while starting.' })
  },
}

export const reviewAcceptForeignScenario: Scenario = {
  name: 'review-accept-foreign',
  description: 'Open agent-2, a file this owner never reviewed and that has no identity: the review asks to claim it, the accept claims it and moves it to its own name.',
  fixtures: [{ name: 'agent-2', reviewed: false }],
  quietMs: 1000,
  async run(ctx) {
    const { filePath } = ctx.agent('agent-2')
    const movedTo = join(dirname(filePath), 'agent-2 (2).adf')
    await openAgent(ctx, filePath)
    const review = await ctx.invoke(IPC.FILE_CHECK_REVIEW) as { configSummary: { digest: string } }
    expect(review).toMatchObject({
      needsReview: true,
      configSummary: { name: 'agent-2', identity: { agentDid: null, fileOwnerDid: null, ownerIsYou: false, scenario: 'unclaimed', needsClaim: true } },
    })
    expect(await ctx.refused(IPC.FILE_REVIEW_ACCEPT, { claim: true, expectedPath: join(dirname(filePath), 'agent-1.adf') }))
      .toMatchObject({ error: 'The open file changed while the review dialog was up — review the current file again' })
    expect(await ctx.invoke(IPC.FILE_REVIEW_ACCEPT, { digest: review.configSummary.digest, claim: true, expectedPath: filePath })).toMatchObject({ movedTo })
    expect(await ctx.invoke(IPC.FILE_CHECK_REVIEW)).toMatchObject({ needsReview: false })
    expect(await ctx.invoke(IPC.DOC_GET_AGENT_CONFIG)).toMatchObject({ name: 'agent-2' })
    expect(await ctx.invoke(IPC.FILE_GET_CURRENT)).toMatchObject({ filePath: movedTo, agentRunning: false })
    await ctx.waitForPush(IPC.TRACKED_DIRS_CHANGED, 'the folder changed', () => true)
  },
  check(run, ctx) {
    const { filePath } = ctx.agent('agent-2')
    expect(pushed(run, IPC.FILE_RENAMED)).toMatchObject([{ oldPath: filePath, newPath: join(dirname(filePath), 'agent-2 (2).adf') }])
    expect(pushed(run, IPC.TRACKED_DIRS_CHANGED)).toMatchObject([{ dirPath: dirname(filePath) }])
    // Refused first, then moved while the second accept ran.
    expect(pushedDuring(run, IPC.FILE_REVIEW_ACCEPT, IPC.FILE_RENAMED)).toEqual([false, true])
    expect(run.state.adf['agents/agent-2.adf'].missing).toBe(true)
    expect(rows(run, 'agent-2 (2)', 'adf_attestations')).toMatchObject([{ role: 'owner', issuer: IDENTITY.ownerDid }, { role: 'operator', issuer: IDENTITY.runtimeDid }])
    expect(rows(run, 'agent-2 (2)', 'adf_meta')).toContainEqual(expect.objectContaining({ key: 'adf_owner_did', value: IDENTITY.ownerDid }))
  },
}

export const templateCreateScenario: Scenario = {
  name: 'template-create',
  description: 'List the templates, create one, and list them again once the change settled.',
  fixtures: [],
  quietMs: 1000,
  // The daemon's own templates folder; here both computers' user data is one folder.
  paths: (remote) => (remote ? [IPC.TEMPLATES_LIST, IPC.TEMPLATE_CREATE] : []),
  async run(ctx) {
    type Templates = { templates: Array<{ id: string; name: string }> }
    const shipped = (await ctx.invoke<Templates>(IPC.TEMPLATES_LIST)).templates
    expect(shipped.map((t) => t.id).sort()).toEqual(['full-access', 'sandboxed', 'standard'])
    expect(await ctx.invoke(IPC.TEMPLATE_CREATE, { name: 'Team agent' })).toMatchObject({ id: 'team-agent' })
    await ctx.waitForPush(IPC.TEMPLATES_CHANGED, 'templates changed', () => true)
    // The folder watcher reports the new file too: within the debounce, or later on a busy machine.
    await new Promise((r) => setTimeout(r, 1500))
    const { templates } = await ctx.invoke<Templates>(IPC.TEMPLATES_LIST)
    expect(templates.filter((t) => t.id === 'team-agent')).toMatchObject([{ name: 'Team agent' }])
    expect(templates).toHaveLength(shipped.length + 1)
  },
  check(run) {
    // One refresh for the write, and at most a few late ones from the folder watcher.
    expect(pushed(run, IPC.TEMPLATES_CHANGED).length).toBeLessThanOrEqual(4)
    expect(run.state.tree).toContain('f user-data/templates/team-agent.adf')
  },
}

export const renameWhileRunningScenario: Scenario = {
  name: 'rename-while-running',
  description: 'Rename agent-1 while it runs (deferred), stop it: the file moves then and the renderer hears of it.',
  fixtures: [{ name: 'agent-1' }, { name: 'agent-2' }],
  quietMs: 1000,
  async run(ctx) {
    const { filePath } = ctx.agent('agent-1')
    const renamed = join(dirname(filePath), 'agent-1-renamed.adf')
    await openAgent(ctx, filePath)
    await ctx.invoke(IPC.AGENT_START, { filePath, hasUserMessage: false })
    expect(await ctx.refused(IPC.FILE_RENAME, { filePath, newName: 'bad/name' })).toMatchObject({ error: 'Name contains characters not allowed in file names.' })
    expect(await ctx.refused(IPC.FILE_RENAME, { filePath, newName: 'agent-2' })).toMatchObject({ error: 'A file named "agent-2.adf" already exists.' })
    expect(await ctx.invoke(IPC.FILE_RENAME, { filePath, newName: 'agent-1-renamed' })).toMatchObject({ filePath, renameDeferred: true })
    expect(await ctx.invoke(IPC.FILE_GET_CURRENT)).toMatchObject({ filePath, agentRunning: true })
    await ctx.invoke(IPC.AGENT_STOP)
    await ctx.waitForPush(IPC.FILE_RENAMED, 'file moved after the stop', () => true)
    expect(await ctx.invoke(IPC.FILE_GET_CURRENT)).toMatchObject({ filePath: renamed, agentRunning: false })
    expect(await ctx.invoke(IPC.DOC_GET_AGENT_CONFIG)).toMatchObject({ name: 'agent-1-renamed' })
  },
  check(run, ctx) {
    const { filePath } = ctx.agent('agent-1')
    expect(pushed(run, IPC.FILE_RENAMED)).toMatchObject([{ oldPath: filePath, newPath: join(dirname(filePath), 'agent-1-renamed.adf') }])
    expect(run.state.adf['agents/agent-1.adf'].missing).toBe(true)
    expect(storedConfig(run, 'agent-1-renamed')).toMatchObject({ name: 'agent-1-renamed' })
    expect(storedConfig(run, 'agent-2')).toMatchObject({ name: 'agent-2' })
  },
}

export const deleteScenario: Scenario = {
  name: 'delete',
  description: 'With agent-1 open, delete agent-2 (closed) and then agent-1 itself (the open file).',
  fixtures: [{ name: 'agent-1' }, { name: 'agent-2' }],
  quietMs: 1000,
  async run(ctx) {
    const agent1 = ctx.agent('agent-1').filePath
    const agent2 = ctx.agent('agent-2').filePath
    await openAgent(ctx, agent1)
    await ctx.invoke(IPC.FILE_DELETE, { filePath: agent2 })
    expect(await ctx.invoke(IPC.FILE_GET_CURRENT)).toMatchObject({ filePath: agent1 })
    await ctx.invoke(IPC.FILE_DELETE, { filePath: agent1 })
    expect(await ctx.invoke(IPC.FILE_GET_CURRENT)).toMatchObject({ filePath: null, agentRunning: false })
    // Already gone: answered as deleted.
    await ctx.invoke(IPC.FILE_DELETE, { filePath: agent2 })
  },
  check(run) {
    // Neither file nor its -wal and -shm stay.
    expect(run.state.tree.filter((line) => line.includes('agents/'))).toEqual(['d agents/'])
  },
}

export const docResourcesScenario: Scenario = {
  name: 'doc-resources',
  description: 'The resource panels of the open file while its agent is not running: document, timers, internal files, meta, tasks, inbox, outbox, local tables, older chat, then save and the table listing.',
  fixtures: [{ name: 'agent-1' }],
  quietMs: 1000,
  async run(ctx) {
    const { filePath } = ctx.agent('agent-1')
    await openAgent(ctx, filePath)
    const before = await ctx.invoke<{ revision: number }>(IPC.DOC_GET_DOCUMENT)
    const saved = await ctx.invoke<{ revision: number }>(IPC.DOC_SET_DOCUMENT, { content: '# Plan\n\nShip it.' })
    expect(saved.revision).toBeGreaterThan(before.revision)
    expect(await ctx.invoke(IPC.DOC_GET_DOCUMENT)).toMatchObject({ content: '# Plan\n\nShip it.', revision: saved.revision })

    expect(await ctx.invoke(IPC.DOC_GET_TIMERS)).toMatchObject({ timers: [] })
    expect(await ctx.refused(IPC.DOC_ADD_TIMER, { mode: 'once_at', at: 1, scope: ['agent'] })).toMatchObject({ error: 'Timestamp must be in the future' })
    const at = 4_102_444_800_000
    const timer = await ctx.invoke<{ id: number }>(IPC.DOC_ADD_TIMER, { mode: 'once_at', at, scope: ['agent'], payload: 'check in' })
    expect(await ctx.invoke(IPC.DOC_GET_TIMERS))
      .toMatchObject({ timers: [{ id: timer.id, schedule: { mode: 'once', at }, next_wake_at: at, payload: 'check in', scope: ['agent'], run_count: 0, loop: 'main' }] })
    await ctx.invoke(IPC.DOC_UPDATE_TIMER, { id: timer.id, mode: 'once_at', at: at + 1000, scope: ['agent'], payload: 'check in later' })
    expect(await ctx.invoke(IPC.DOC_GET_TIMERS)).toMatchObject({ timers: [{ id: timer.id, next_wake_at: at + 1000, payload: 'check in later' }] })
    await ctx.invoke(IPC.DOC_DELETE_TIMER, { id: timer.id })

    await ctx.invoke(IPC.DOC_WRITE_INTERNAL_FILE, { path: 'notes/a.md', content: 'first note' })
    await ctx.invoke(IPC.DOC_RENAME_INTERNAL_FILE, { oldPath: 'notes/a.md', newPath: 'notes/b.md' })
    await ctx.invoke(IPC.DOC_SET_FILE_PROTECTION, { path: 'notes/b.md', protection: 'read_only' })
    expect(await ctx.invoke(IPC.DOC_READ_INTERNAL_FILE, { path: 'notes/b.md', binaryContent: false })).toMatchObject({ content: 'first note', mimeType: 'text/markdown' })
    await ctx.refused(IPC.DOC_DELETE_INTERNAL_FILE, { path: 'notes/missing.md' })

    const meta = async () => (await ctx.invoke<{ entries: Array<{ key: string; value: string }> }>(IPC.DOC_GET_ALL_META)).entries
    await ctx.invoke(IPC.DOC_SET_META, { key: 'my_key', value: 'my value' })
    expect(await meta()).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'my_key', value: 'my value' }),
      expect.objectContaining({ key: 'adf_name', value: 'agent-1' }),
    ]))
    await ctx.invoke(IPC.DOC_DELETE_META, { key: 'my_key' })

    expect(await ctx.invoke(IPC.DOC_GET_TASKS, {})).toMatchObject({ tasks: [] })
    expect(await ctx.invoke(IPC.DOC_GET_INBOX)).toMatchObject({ inbox: { messages: [], counts: { unread: 0, read: 0, archived: 0 } } })
    expect(await ctx.invoke(IPC.DOC_GET_OUTBOX)).toMatchObject({ outbox: { messages: [] } })
    expect(await ctx.invoke(IPC.DOC_LIST_LOCAL_TABLES)).toMatchObject({ tables: [{ name: 'adf_audit', row_count: 0 }] })
    expect(await ctx.refused(IPC.DOC_QUERY_LOCAL_TABLE, { table: 'adf_config' })).toMatchObject({ rows: [], error: 'Invalid table name' })
    expect(await ctx.invoke(IPC.DOC_GET_CHAT_OLDER, { beforeSeq: 1_000_000 })).toMatchObject({ uiLog: [], earlierCount: 0 })
    await ctx.invoke(IPC.FILE_SAVE)
    expect((await ctx.invoke<{ tables: unknown[] }>(IPC.FILE_LIST_TABLES, { filePath })).tables).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'adf_files', row_count: 6 }), expect.objectContaining({ name: 'adf_loop', row_count: 0 }),
    ]))
  },
  check(run) {
    const files = storedFiles(run, 'agent-1')
    expect(files['README.md']).toBe(hashOf('# Plan\n\nShip it.'))
    expect(files['notes/b.md']).toBe(hashOf('first note'))
    expect(files).not.toHaveProperty('notes/a.md')
    expect(rows(run, 'agent-1', 'adf_files')).toContainEqual(expect.objectContaining({ path: 'notes/b.md', protection: 'read_only' }))
    expect(rows(run, 'agent-1', 'adf_timers')).toEqual([])
    expect(rows<{ key: string }>(run, 'agent-1', 'adf_meta').map((r) => r.key)).not.toContain('my_key')
  },
}

export const DOCUMENT_SCENARIOS: readonly Scenario[] = [
  switchWithBackgroundScenario,
  passwordUnlockScenario,
  configDuringStartScenario,
  reviewAcceptForeignScenario,
  templateCreateScenario,
  renameWhileRunningScenario,
  deleteScenario,
  docResourcesScenario,
]
