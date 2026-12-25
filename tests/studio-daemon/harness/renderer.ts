import { basename } from 'node:path'
import { expect } from 'vitest'
import { IPC } from '../../../src/shared/constants/ipc-channels'
import type { ScenarioContext } from './scenario'

/** The renderer's own call sequences and waits that several scenarios share. */

type AgentEvent = { type?: string; loop?: string; payload?: { state?: string; filePath?: string } }

export const isEvent = (type: string, loop?: string) => (p: unknown): boolean =>
  (p as AgentEvent)?.type === type && (p as AgentEvent).loop === loop
export const isState = (state: string, loop?: string) => (p: unknown): boolean =>
  isEvent('state_changed', loop)(p) && (p as AgentEvent).payload?.state === state
/** A background batch carrying `type` for `filePath` (and `match` on its payload). */
export const inBatch = (type: string, filePath: string, match: (payload: { state?: string; loop?: string }) => boolean = () => true) => (p: unknown): boolean =>
  Array.isArray(p) && (p as AgentEvent[]).some((e) => e?.type === type && e.payload?.filePath === filePath && match(e.payload))

type UiLog = Array<{ type: string; content: unknown; metadata?: { category?: string } }>

export interface OpenedAgent {
  success?: boolean
  agentWasRunning?: boolean
  needsPassword?: boolean
  batch?: { agentConfig: { name: string } & Record<string, unknown>; document: string; configRevision?: number; chat: { uiLog: UiLog } }
}

/** useAdfFile.openFile: FILE_OPEN, then fetchFileContents (batch + default editor tabs), all of the opened file. */
export async function openAgent(ctx: ScenarioContext, filePath: string): Promise<OpenedAgent> {
  const opened = await ctx.invoke<OpenedAgent>(IPC.FILE_OPEN, { filePath })
  expect(opened).toMatchObject({ success: true, filePath })
  if (opened.needsPassword) return opened
  const batch = await ctx.invoke<NonNullable<OpenedAgent['batch']>>(IPC.DOC_GET_BATCH)
  expect(batch.agentConfig.name).toBe(basename(filePath, '.adf'))
  for (const [path, heading] of [['mind.md', '# Mind'], ['soul.md', '# Soul']]) {
    const file = await ctx.invoke<{ content: string }>(IPC.DOC_READ_INTERNAL_FILE, { path, binaryContent: false })
    expect(file.content.split('\n')[0]).toBe(heading)
  }
  return { ...opened, batch }
}

/** DOC_GET_CHAT as the chat shows it: `[type, text]` per entry, a context entry by its category. */
export async function readChat(ctx: ScenarioContext, args: { loop?: string } = {}): Promise<Array<[string, string]>> {
  const { chatHistory } = await ctx.invoke<{ chatHistory: { uiLog: UiLog } }>(IPC.DOC_GET_CHAT, args)
  return chatLines(chatHistory.uiLog)
}

/** A chat log, from DOC_GET_CHAT or the `chat` of an opened agent's batch, as readChat gives it. */
export function chatLines(uiLog: UiLog): Array<[string, string]> {
  return uiLog.map((e) => [e.type, e.type === 'context' ? e.metadata?.category ?? '' : String(e.content)])
}
