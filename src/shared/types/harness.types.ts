/** The app that calls: Claude Code, Codex, Cursor. */
export interface HarnessInfo { name: string; version?: string }

export interface HarnessToolCallBody { input?: Record<string, unknown>; harness: HarnessInfo }
export interface HarnessToolResult { content: string; isError: boolean; errorCode?: string }

/** A finished turn held in another app. */
export interface HarnessTurn {
  /** Unique per turn. A key the agent's log already holds adds nothing. */
  key: string
  /** Default main. */
  loop?: string
  harness: HarnessInfo
  model?: string
  messages: Array<{ role: 'user' | 'assistant'; text: string }>
}
export type HarnessTurnResult = { duplicate: true } | { duplicate: false; firstSeq: number; lastSeq: number }
