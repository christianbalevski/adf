/**
 * The daemon-backend channel map (src/main/backend/channel-map.ts) against the
 * code it describes: every channel classified once, each entry's kind matching
 * how preload and main use the channel, and every listed route documented in
 * the OpenAPI contract.
 *
 * The compile-time half (`satisfies Record<IpcChannel | RawChannel, …>`) makes
 * an unclassified IPC constant a type error; these checks cover what the type
 * system cannot see.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import spec from '../../docs/daemon/openapi.json'
import { IPC } from '../../src/shared/constants/ipc-channels'
import {
  CHANNEL_MAP,
  RAW_CHANNELS,
  channelScope,
  type ChannelEntry,
  type ChannelKind,
  type MappedChannel,
} from '../../src/main/backend/channel-map'
import { RUNTIME_PUSH_CHANNELS } from '../../src/shared/constants/runtime-push-channels'

const ROOT = join(__dirname, '..', '..')

function sourceFiles(dir: string): Array<{ path: string; text: string }> {
  const out: Array<{ path: string; text: string }> = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...sourceFiles(p))
    else if (/\.tsx?$/.test(entry.name)) out.push({ path: p, text: readFileSync(p, 'utf8') })
  }
  return out
}

const mainFiles = sourceFiles(join(ROOT, 'src', 'main'))
/** Without the map itself, whose keys look like a handler table's. */
const handlerFiles = mainFiles.filter((f) => !f.path.endsWith('channel-map.ts'))
const preload = readFileSync(join(ROOT, 'src', 'shared', 'adf-api.ts'), 'utf8')
const entries = Object.entries(CHANNEL_MAP) as Array<[MappedChannel, ChannelEntry]>
const nameOf = new Map<string, string>(Object.entries(IPC).map(([name, value]) => [value, name]))

/** How preload and main actually use an IPC constant. */
function observedKind(name: string): { kind: ChannelKind | 'none'; registered: boolean; sent: boolean } {
  const ref = `IPC\\.${name}\\b`
  // ipcMain directly, or a key of a daemon-mode handler table (context.ts DaemonHandlerTable).
  const registered = handlerFiles.some((f) => new RegExp(`ipcMain\\.(handle|on)\\(\\s*${ref}|\\[${ref}\\]:`).test(f.text))
  // A window's send, or the output bridge's.
  const sent = handlerFiles.some((f) => new RegExp(`\\bsend(All)?\\(\\s*${ref}|channel: ${ref}`).test(f.text))
  if (new RegExp(`ipcRenderer\\.invoke\\(\\s*${ref}`).test(preload)) return { kind: 'invoke', registered, sent }
  if (new RegExp(`ipcRenderer\\.send\\(\\s*${ref}`).test(preload)) return { kind: 'send', registered, sent }
  if (new RegExp(`ipcRenderer\\.on\\(\\s*${ref}`).test(preload)) return { kind: 'push', registered, sent }
  return { kind: 'none', registered, sent }
}

/** "GET /agents/:id/config" -> openapi.json has paths['/agents/{id}/config'].get */
function documented(route: string): boolean {
  const match = /^(GET|POST|PUT|PATCH|DELETE) (\/\S*)$/.exec(route)
  if (!match) return false
  const path = match[2].replace(/:([A-Za-z]+)/g, '{$1}')
  const ops = (spec as { paths: Record<string, Record<string, unknown>> }).paths[path]
  return !!ops && match[1].toLowerCase() in ops
}

describe('no dead channels (review item 6)', () => {
  it('Test connection is gone: no BACKEND_REMOTE_CHECK channel, no checkRemoteBackend bridge method', async () => {
    const { readFileSync } = await import('node:fs')
    const { join } = await import('node:path')
    expect(Object.keys(IPC)).not.toContain('BACKEND_REMOTE_CHECK')
    for (const file of ['src/preload/api.ts', 'src/preload/index.ts', 'src/shared/adf-api.ts', 'src/main/backend/backend-settings-ipc.ts']) {
      expect(readFileSync(join(__dirname, '../..', file), 'utf-8'), file).not.toMatch(/checkRemoteBackend|BACKEND_REMOTE_CHECK/)
    }
  })
})

describe('channel map', () => {
  it('classifies every IPC channel and raw channel exactly once', () => {
    const expected = [...Object.values(IPC), ...RAW_CHANNELS].sort()
    expect(Object.keys(CHANNEL_MAP).sort()).toEqual(expected)
    expect(new Set(Object.values(IPC)).size).toBe(Object.values(IPC).length)
  })

  it('gives each IPC channel the kind preload and main use it as', () => {
    const mismatches: string[] = []
    for (const [name, value] of Object.entries(IPC)) {
      const entry = CHANNEL_MAP[value]
      const seen = observedKind(name)
      if (entry.kind !== seen.kind) mismatches.push(`${name}: map says ${entry.kind}, preload uses it as ${seen.kind}`)
      if ((seen.kind === 'invoke' || seen.kind === 'send') && !seen.registered) mismatches.push(`${name}: no ipcMain handler in src/main`)
      if (seen.kind === 'push' && !seen.sent) mismatches.push(`${name}: no webContents.send in src/main`)
      if (seen.kind === 'none' && (seen.registered || seen.sent)) mismatches.push(`${name}: used in main but not exposed in preload`)
    }
    expect(mismatches).toEqual([])
  }, 30_000) // one regex scan of src/main per channel: slow under a loaded parallel run

  it('lists every raw string channel src/main uses, and only those', () => {
    const raw = new Set<string>()
    for (const f of mainFiles) {
      for (const line of f.text.split('\n')) {
        if (/^\s*(\*|\/\/)/.test(line)) continue // comments
        for (const m of line.matchAll(/(?:\.send|ipcMain\.(?:handle|on|once))\(\s*['"`]([^'"`]+)['"`]/g)) raw.add(m[1])
      }
    }
    expect([...raw].sort()).toEqual([...RAW_CHANNELS].sort())
  })

  it('gives each proxied channel a route, and each proxied push a frame', () => {
    const bad: string[] = []
    for (const [channel, entry] of entries) {
      const label = nameOf.get(channel) ?? channel
      if (entry.class === 'local') {
        if (entry.frame) bad.push(`${label}: local entry with a frame`)
        continue
      }
      if (entry.kind === 'push') {
        if (!entry.frame) bad.push(`${label}: push without a client-stream frame`)
        if (entry.routes.length > 0) bad.push(`${label}: push with request routes`)
      } else if (entry.class === 'proxied' && entry.routes.length === 0) {
        bad.push(`${label}: proxied without a route`)
      }
      if ((entry.class === 'remote-variant' || entry.class === 'remote-unsupported') && !entry.remote) {
        bad.push(`${label}: ${entry.class} without its remote behaviour`)
      }
    }
    expect(bad).toEqual([])
  })

  it('names only routes documented in docs/daemon/openapi.json', () => {
    const missing = entries.flatMap(([channel, entry]) =>
      entry.routes.filter((route) => !documented(route)).map((route) => `${nameOf.get(channel) ?? channel}: ${route}`))
    expect(missing).toEqual([])
  })
})

describe('runtime scopes (docs/design/multi-runtime.md §4.2)', () => {
  const AGGREGATE = [IPC.APPROVALS_CHANGED, IPC.CONNECTION_CHANGED, IPC.WINDOW_AGENTS_CHANGED, IPC.APPROVALS_REVEAL].sort()
  /** `local` channels reviewed in phase 1 that act on one runtime. */
  const LOCAL_ON_RUNTIME = [IPC.REMOTE_PICKER_REQUEST, IPC.REMOTE_PICKER_RESPOND].sort()

  it('gives every entry a scope: runtime for proxied and remote classes, studio for local, aggregate for the listed four', () => {
    const bad: string[] = []
    for (const [channel, entry] of entries) {
      const label = nameOf.get(channel) ?? channel
      if (!['runtime', 'studio', 'aggregate'].includes(entry.scope)) { bad.push(`${label}: no scope`); continue }
      if (channelScope(channel) !== entry.scope) bad.push(`${label}: channelScope disagrees`)
      if ((AGGREGATE as string[]).includes(channel)) { if (entry.scope !== 'aggregate') bad.push(`${label}: not aggregate`); continue }
      if ((LOCAL_ON_RUNTIME as string[]).includes(channel)) { if (entry.scope !== 'runtime') bad.push(`${label}: not runtime`); continue }
      const want = entry.class === 'local' ? 'studio' : 'runtime'
      if (entry.scope !== want) bad.push(`${label}: ${entry.scope}, expected ${want}`)
    }
    expect(bad).toEqual([])
    expect(entries.filter(([, e]) => e.scope === 'aggregate').map(([c]) => c).sort()).toEqual(AGGREGATE)
  })

  it('aggregate channels are pushes: there is no aggregate call to tag', () => {
    expect(entries.filter(([, e]) => e.scope === 'aggregate' && e.kind !== 'push').map(([c]) => nameOf.get(c) ?? c)).toEqual([])
  })

  it('keeps preload\'s runtime push list equal to the map\'s', () => {
    const fromMap = entries.filter(([, e]) => e.kind === 'push' && e.scope === 'runtime').map(([c]) => c).sort()
    expect([...RUNTIME_PUSH_CHANNELS].sort()).toEqual(fromMap)
  })

  it('studio channels registered outside the backend registration go through the guard that refuses a tag', () => {
    // daemon-mode/index.ts routes its own studio channels (and refuses a tag there).
    const exempt = [join('backend', 'daemon-mode', 'index.ts')]
    const offenders: string[] = []
    for (const f of mainFiles) {
      if (exempt.some((e) => f.path.endsWith(e))) continue
      const registersStudio = [...f.text.matchAll(/ipcMain\.(?:handle|on)\(\s*IPC\.([A-Z_0-9]+)/g)]
        .some((m) => CHANNEL_MAP[(IPC as Record<string, MappedChannel>)[m[1]]]?.scope === 'studio')
      if (!registersStudio) continue
      if (!/import \{ ipcMain \} from '[./]+(backend\/)?studio-ipc'/.test(f.text)) offenders.push(f.path)
    }
    expect(offenders).toEqual([])
  })
})
