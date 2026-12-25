import { IPC } from '../../../src/shared/constants/ipc-channels'
import type { NotificationsSnapshot } from '../../../src/shared/types/ipc.types'
import type { BootedBackend, Backend } from './backend'
import { createFakeElectron, type DialogScript, type PushRecord } from './electron-fake'
import { createTestEnv, writeSettingsFile, type TestEnv } from './env'
import { baseSettings, createFixtureAgents, type FixtureAgent, type FixtureName, type FixtureSpec } from './fixtures'
import { defaultScript, startMockLlm, type LlmRequestView, type LlmScript, type MockLlm, type StreamTiming } from './mock-llm'
import { isCoalescedHint, refusalOf, type RunRecord, type StepRecord } from './run-record'
import { readDisk, ruleProblems } from './rules'
import { isSave, readStored, saveProblems, type Stored } from './saves'
import { agentName, fixtureSecrets, keystoreSecrets, secretFields, type Secrets } from './secrets'
import { inspect } from 'node:util'
import { dumpPersistedState } from './state-dump'

/**
 * A scenario: the renderer's own call sequence for one flow, written once and
 * run against a local and a remote daemon. It asserts the answers as they
 * come (`run`) and, once the run is over, what was pushed, shown and stored
 * (`check`). Both read `ctx.remote` where the two differ.
 */
export interface Scenario {
  name: string
  description: string
  fixtures: readonly FixtureSpec[]
  /** Merged over `baseSettings`; a function gets the run's environment (paths such as `agentsDir`). */
  settings?: Record<string, unknown> | ((env: TestEnv) => Record<string, unknown>)
  /**
   * `boot`: the boot envelope sweep runs at boot and has finished before
   * `run` starts, in every backend. Default: it never runs (it is on a 2 s
   * timer, so what the scenario sees would depend on the run's speed).
   */
  envelopeSweep?: 'boot'
  llm?: LlmScript
  /**
   * After `run` returns the scenario is done: the backend must then stay
   * silent (no push, no LLM request) for this long, or the run fails. A
   * scenario waits explicitly for every push it expects.
   */
  quietMs: number
  /**
   * The model's replies stream to an agent that is not the open file's: the
   * window gets no text deltas for them, so the streaming check has nothing
   * to measure and is skipped.
   */
  backgroundStreamsOnly?: boolean
  /**
   * Which streamed replies go to the open file's agent, by their request;
   * default every one. Replies to a background agent push no text deltas,
   * so the streaming check measures only these.
   */
  shownStream?: (request: LlmRequestView) => boolean
  /**
   * The warnings and errors the agents' logs hold at the end, as
   * `<agent> <event>`; default none (checks.ts).
   */
  warnings?: readonly string[]
  /** The dialogs, notifications and browser pages the owner sees, by API name in order; default none (checks.ts). */
  shows?: (remote: boolean) => readonly string[]
  /** The agents still held at the end, by name: running, or held by another app; default none (checks.ts). */
  held?: readonly string[]
  /**
   * Where the run shows a secret on purpose: the channel (`push <channel>`,
   * `native <api>`, `<agent> <table>`) and the secret; default nowhere (rules.ts).
   */
  reveals?: (remote: boolean) => ReadonlyArray<readonly [place: string, secret: string]>
  /** Secrets the scenario's own servers issue, e.g. an OAuth token. */
  secrets?: readonly string[]
  /** Where a path of the other computer is meant to be, as rules.ts names the place; default nowhere. */
  paths?: (remote: boolean) => readonly string[]
  /** Channels on which an equal push may come again, e.g. a second connect; default none (checks.ts). Assert how often. */
  repeats?: readonly string[]
  run(ctx: ScenarioContext): Promise<void>
  /** Asserts on the finished run; `ctx` is for its paths and `remote` only. */
  check?(run: RunRecord, ctx: ScenarioContext): void
}

export interface ScenarioContext {
  readonly env: TestEnv
  readonly llm: MockLlm
  /** Studio is on a daemon of another computer. */
  readonly remote: boolean
  /** The remote daemon's `host:port`, as Studio names it ('' on a local daemon). */
  readonly remoteAddress: string
  agent(name: FixtureName): FixtureAgent
  /** `ipcRenderer.invoke`. A rejected handler is recorded and rethrown. */
  invoke<T = unknown>(channel: string, ...args: unknown[]): Promise<T>
  /**
   * `invoke` for a call the backend must refuse: checked to be a refusal
   * (checks.ts), which any other call must not be.
   */
  refused<T = Record<string, unknown>>(channel: string, ...args: unknown[]): Promise<T>
  /** `ipcRenderer.send`. */
  send(channel: string, ...args: unknown[]): void
  /**
   * Wait for a push on `channel` whose first argument satisfies `match`,
   * counting only pushes after the previous wait on the same channel.
   */
  waitForPush(channel: string, description: string, match: (payload: unknown) => boolean, timeoutMs?: number): Promise<unknown>
  /** Answer native dialogs from now on. */
  setDialogs(script: DialogScript): void
}

/** Wait for the runtime's separate notification snapshot for a background reply. */
export async function waitForFinishedNotice(ctx: ScenarioContext, filePath: string, preview: string): Promise<void> {
  await ctx.waitForPush(IPC.APPROVALS_CHANGED, `finished notice for ${JSON.stringify(preview)}`, (value) =>
    (value as NotificationsSnapshot | undefined)?.history.some((row) =>
      row.kind === 'finished' && row.filePath === filePath && row.preview === preview) === true)
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

export interface RunOptions {
  /**
   * For a race whose losing call may fail either way: a rejected invoke
   * answers `undefined`, and the quiet window and the streaming check are
   * skipped. The fences, the real-state check and leaks still fail the run.
   */
  tolerant?: boolean
}

type HandleList = () => object[]
const activeHandles: HandleList = () => (process as unknown as { _getActiveHandles(): object[] })._getActiveHandles()

function describeHandle(h: object): string {
  const name = h.constructor?.name ?? 'handle'
  const sock = h as { remoteAddress?: string; remotePort?: number; localPort?: number; address?: () => unknown }
  if (sock.remotePort) return `${name} → ${sock.remoteAddress}:${sock.remotePort}`
  if (typeof sock.address === 'function') {
    try { return `${name} listening ${JSON.stringify(sock.address())}` } catch { /* closed */ }
  }
  return name
}

/** What Studio logs during the run; still printed. */
function recordConsole(): { text(): string; stop(): void } {
  const lines: string[] = []
  const undo = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) => {
    const original = console[level]
    console[level] = (...args: unknown[]) => { lines.push(args.map((a) => (typeof a === 'string' ? a : inspect(a, { depth: 8 }))).join(' ')); original(...args) }
    return () => { console[level] = original }
  })
  return { text: () => lines.join('\n'), stop: () => undo.forEach((f) => f()) }
}

/** Handles opened during the run that are still open: give closing sockets a moment, then report. */
async function leakedHandles(before: Set<object>): Promise<string[]> {
  let left: object[] = []
  for (let i = 0; i < 20; i++) {
    left = activeHandles().filter((h) => !before.has(h))
    if (left.length === 0) return []
    await sleep(25)
  }
  return left.map((h) => `active handle after shutdown: ${describeHandle(h)}`)
}

/** Run one scenario against one backend in a fresh isolated environment, with its own checks. */
export async function runScenario(scenario: Scenario, backend: Backend, opts: RunOptions = {}): Promise<{ run: RunRecord; ctx: ScenarioContext }> {
  const env = await createTestEnv(scenario.name)
  if (scenario.envelopeSweep) process.env.ADF_TEST_ENVELOPE_SWEEP = scenario.envelopeSweep
  const handlesBefore = new Set(activeHandles())
  const llm = await startMockLlm(scenario.llm ?? defaultScript, { now: () => Date.now() - env.startedAt })
  env.allowPort(Number(new URL(llm.baseUrl).port))
  let llmOpen = true
  const electron = createFakeElectron(env)
  const steps: StepRecord[] = []
  const problems: string[] = []
  const saves: string[] = []
  let booted: BootedBackend | null = null
  const secrets: Secrets = fixtureSecrets(scenario.fixtures)
  scenario.secrets?.forEach((value, i) => secrets.set(`secret ${i + 1} of the scenario`, Buffer.from(value)))
  const stored: Stored[] = []
  const readAll = (boot = false) => {
    const now = readStored(env, boot)
    stored.push(now)
    for (const [file, keys] of Object.entries(now.keys)) for (const [name, value] of keystoreSecrets(agentName(file), keys)) secrets.set(`${name} #${stored.length}`, value)
    return now
  }
  let openFile: string | null = null
  const log = recordConsole()
  try {
    const agents = createFixtureAgents(env, scenario.fixtures)
    writeSettingsFile(env, baseSettings(env, llm, agents, typeof scenario.settings === 'function' ? scenario.settings(env) : scenario.settings))
    readAll(true)
    booted = await backend.boot(env, electron)
    for (const [name, value] of Object.entries(booted.tokens ?? {})) secrets.set(name, Buffer.from(value))

    const waitCursor = new Map<string, number>()
    // A real invoke answers the renderer, and the renderer's next invoke
    // reaches main, each as a macrotask: work main queued with process.nextTick
    // or a promise (AGENT_START's startup dispatch) runs in between. Yield one
    // macrotask after each invoke so a scenario's next step cannot run before it.
    const ipcTurn = () => new Promise<void>((resolve) => setImmediate(resolve))
    const invoke = async (channel: string, args: unknown[], refusal: boolean): Promise<unknown> => {
      const handler = electron.handlers.get(channel)
      if (!handler) throw new Error(`no handler registered for ${channel}`)
      const before = electron.pushes.length
      if (/credential|identity|settings/.test(channel)) for (const [field, value] of secretFields(args)) secrets.set(`${field} ${value.length} of ${channel}`, Buffer.from(value))
      const was = isSave(channel) ? readAll() : null
      const checkSave = async (result: unknown, refused: boolean) => {
        const problems = () => (was ? saveProblems(channel, args[0], openFile, result, refused, was, readAll()) : [])
        let found = problems()
        // Studio's own settings file is written after the answer.
        for (let i = 0; i < 20 && found.length > 0; i++) { await sleep(50); found = problems() }
        saves.push(...found)
      }
      try {
        const result = await handler(electron.ipcEvent(), ...structuredClone(args)) // copies, as over IPC
        await checkSave(result, refusalOf(result) !== null)
        if (channel === IPC.FILE_OPEN && refusalOf(result) === null) openFile = (args[0] as { filePath?: string }).filePath ?? openFile
        steps.push({
          kind: 'invoke', channel, args,
          result: result === undefined ? result : structuredClone(result),
          pushes: { before, after: electron.pushes.length },
          ...(refusal ? { refusal } : {}),
        })
        await ipcTurn()
        return result
      } catch (err) {
        await checkSave(null, true)
        const e = err as { name?: unknown; message?: unknown; code?: unknown }
        steps.push({
          kind: 'invoke-error', channel, args,
          error: { name: String(e?.name ?? 'Error'), message: String(e?.message ?? err), ...(e?.code !== undefined ? { code: e.code } : {}) },
          pushes: { before, after: electron.pushes.length },
        })
        await ipcTurn()
        if (opts.tolerant) return undefined
        throw err
      }
    }
    const ctx: ScenarioContext = {
      env,
      llm,
      remote: booted.remoteAddress !== undefined,
      remoteAddress: booted.remoteAddress ?? '',
      agent(name) {
        const found = agents[name]
        if (!found) throw new Error(`scenario ${scenario.name} has no fixture ${name}`)
        return found
      },
      invoke: <T>(channel: string, ...args: unknown[]) => invoke(channel, args, false) as Promise<T>,
      refused: <T>(channel: string, ...args: unknown[]) => invoke(channel, args, true) as Promise<T>,
      send(channel, ...args) {
        const fns = electron.listeners.get(channel)
        if (!fns?.length) throw new Error(`no listener registered for ${channel}`)
        steps.push({ kind: 'send', channel, args, pushes: { before: electron.pushes.length } })
        for (const fn of fns) fn(electron.ipcEvent(), ...args)
      },
      async waitForPush(channel, description, match, timeoutMs = 15_000) {
        const deadline = Date.now() + timeoutMs
        let index = waitCursor.get(channel) ?? 0
        for (;;) {
          for (; index < electron.pushes.length; index++) {
            const push = electron.pushes[index]
            if (push.channel === channel && match(push.args[0])) {
              waitCursor.set(channel, index + 1)
              steps.push({ kind: 'wait', channel, description, pushes: { matched: push.seq } })
              return push.args[0]
            }
          }
          if (Date.now() > deadline) {
            throw new Error(`timed out waiting for ${channel}: ${description}`)
          }
          await sleep(10)
        }
      },
      setDialogs(script) { electron.dialogs = script },
    }

    await scenario.run(ctx)

    // Declared done: anything that arrives now was not waited for, apart
    // from the trailing hint of the last write (run-record.ts).
    const pushesAtDone = electron.pushes.length
    const requestsAtDone = llm.requests.length
    await sleep(scenario.quietMs)
    const latePushes = electron.pushes.slice(pushesAtDone).filter((p) => !isCoalescedHint(p.channel))
    if (!opts.tolerant && (latePushes.length > 0 || llm.requests.length > requestsAtDone)) {
      throw new Error([
        `studio-daemon harness: ${scenario.name} was done but the backend kept going within ${scenario.quietMs} ms:`,
        ...latePushes.map((p) => `${p.channel} ${JSON.stringify(p.args[0])?.slice(0, 120)}`),
        ...(llm.requests.length > requestsAtDone ? [`${llm.requests.length - requestsAtDone} LLM request(s)`] : []),
      ].join('\n'))
    }

    // State while the backend still runs: what the user has at this point.
    const fixtureFiles = Object.values(agents).map((a) => a.filePath)
    // Token usage is flushed on a 5 s debounce: the dump waits for that flush.
    await booted.usageOnDisk()
    const state = dumpPersistedState(env, fixtureFiles)
    readAll()
    const disk = readDisk(env)

    // Teardown with the window open, as on quit: its pushes are part of the run.
    const before = electron.pushes.length
    const running: BootedBackend = booted
    booted = null
    await running.shutdown()
    steps.push({ kind: 'shutdown', pushes: { before, after: electron.pushes.length } })
    electron.closeWindow()
    problems.push(...running.leaks())
    if (electron.missing.length > 0) {
      problems.push(`electron members the fake lacks were used: ${[...new Set(electron.missing)].join(', ')}`)
    }
    await llm.close()
    llmOpen = false
    problems.push(...(await leakedHandles(handlesBefore)))
    const shown = scenario.shownStream
    if (!scenario.backgroundStreamsOnly && !opts.tolerant) {
      problems.push(...streamingProblems(streamingReport(electron.pushes, shown ? llm.streams.filter((st) => shown(llm.requests[st.request])) : llm.streams)))
    }
    env.assertRealStateUntouched()
    if (problems.length) throw new Error(`studio-daemon harness: ${scenario.name}:\n${problems.join('\n')}`)

    const remote = ctx.remote
    const run: RunRecord = {
      scenario: scenario.name,
      steps,
      pushes: [...electron.pushes],
      local: [...electron.localCalls],
      llm: [...llm.requests],
      state,
      streams: [...llm.streams],
    }
    const broken = [...saves, ...ruleProblems({ env, scenario, run, remote, secrets, log: log.text(), sent: running.sent ?? [], stored, disk })]
    if (broken.length) throw new Error(`${scenario.name} breaks the general rules (rules.ts):\n${broken.join('\n')}`)
    scenario.check?.(run, ctx)
    return { run, ctx }
  } finally {
    log.stop()
    if (booted) await booted.shutdown().catch(() => {})
    if (llmOpen) await llm.close().catch(() => {})
    env.dispose()
  }
}

/**
 * Streaming check, run inside every `runScenario`. The mock LLM writes text slices 200 ms apart, past the
 * executor's 50 ms batch window, so each slice must arrive as its own
 * `text_delta_batch` on AGENT_EVENT, and each within SLICE_DELTA_BOUND_MS of
 * its write.
 *
 * `STUDIO_DAEMON_SLICE_BOUND_MS` overrides the bound for a loaded CI machine; it
 * only widens what counts as on time.
 */
export const SLICE_DELTA_BOUND_MS = Number(process.env.STUDIO_DAEMON_SLICE_BOUND_MS) > 0 ? Number(process.env.STUDIO_DAEMON_SLICE_BOUND_MS) : 50 + 250

export interface StreamingReport {
  /** Text slices written by the mock LLM, all replies. */
  slices: number
  /** text_delta_batch pushes on AGENT_EVENT. */
  batches: number
  /** Per slice, in write order: ms from its write to the batch that carried it. */
  sliceLatencyMs: number[]
}

export function streamingReport(pushes: readonly PushRecord[], streams: readonly StreamTiming[]): StreamingReport {
  const batches = pushes.filter((p) =>
    p.channel === IPC.AGENT_EVENT && (p.args[0] as { type?: string })?.type === 'text_delta_batch')
  const writes = streams.flatMap((s) => s.textWrites).sort((a, b) => a - b)
  // The k-th slice written is carried by the k-th batch pushed.
  const sliceLatencyMs = writes.map((w, k) => (batches[k] ? batches[k].t - w : Number.POSITIVE_INFINITY))
  return { slices: writes.length, batches: batches.length, sliceLatencyMs }
}

/** The streaming problems of one run ([] = streamed as a real model streams). */
export function streamingProblems(report: StreamingReport): string[] {
  const out: string[] = []
  if (report.batches !== report.slices) {
    out.push(`streaming: ${report.slices} text slice(s) arrived as ${report.batches} text_delta_batch push(es)`)
  }
  report.sliceLatencyMs.forEach((ms, k) => {
    if (!(ms >= 0 && ms <= SLICE_DELTA_BOUND_MS)) out.push(`streaming: slice ${k + 1} reached the window after ${ms} ms (bound ${SLICE_DELTA_BOUND_MS} ms)`)
  })
  return out
}
