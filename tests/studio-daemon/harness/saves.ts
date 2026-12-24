import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { IPC } from '../../../src/shared/constants/ipc-channels'
import type { TestEnv } from './env'
import { agentFiles, agentName, readAgent, type KeystoreRow } from './secrets'

/**
 * A save changes only what was sent (rules.ts): the stored settings, agent
 * configs and keystores before and after each save, as one flat list of
 * `<place>.<field>` to value.
 */
export interface Stored { fields: Map<string, unknown>; keys: Record<string, Record<string, KeystoreRow>> }

/** Written beside every save: the time of the last change, and a font default Studio adds once after its start. */
const UNSENT = /\.metadata\.updated_at$|^settings\.uiFont/

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object'
const nameOf = (v: unknown) => (isObject(v) ? v.id ?? v.name ?? v.type ?? v.key : undefined)

/** Leaves by path, an empty list or object as none; a list's entries go by their id or name, so another order of them changes nothing. */
function flatten(value: unknown, path: string, out = new Map<string, unknown>()): Map<string, unknown> {
  if (isObject(value) && Object.keys(value).length > 0) {
    for (const [key, v] of Object.entries(value)) flatten(v, `${path}.${Array.isArray(value) ? String(nameOf(v) ?? key) : key}`, out)
  } else if (value !== undefined && !isObject(value) && !UNSENT.test(path)) out.set(path, value)
  return out
}

/** `boot`: nothing runs yet, so the files are opened as their owner would and no `-wal` stays beside them. */
export function readStored(env: TestEnv, boot = false): Stored {
  const fields = new Map<string, unknown>()
  const keys: Stored['keys'] = {}
  for (const name of ['adf-settings.json', 'studio-client-settings.json']) {
    const file = join(env.userDataDir, name)
    if (existsSync(file)) flatten(JSON.parse(readFileSync(file, 'utf-8')), 'settings', fields)
  }
  for (const file of agentFiles(env)) {
    const agent = readAgent(file, !boot)
    if (!agent) continue
    keys[file] = agent.keys
    flatten(agent.config, `${file}.config`, fields)
    for (const [purpose, row] of Object.entries(agent.keys)) flatten({ value: row.value?.toString('utf-8') ?? 'locked', code_access: row.code_access }, `${file}.keys.${purpose}`, fields)
  }
  return { fields, keys }
}

/** What a save sends: the places it is about and the value of each (undefined: removed). `replace`: what the value leaves out goes. */
type Save = { sent: Record<string, unknown>; replace?: boolean }
type Args = Record<string, unknown> & { filePath: string; provider: { id: string }; serverConfig: { name: string; npmPackage?: string; envKeys?: string[] } }

const key = (a: Args, purpose: string, value: unknown): Save => ({ sent: { [`${a.filePath}.keys.${purpose}`]: { value } } })
const SAVES: Record<string, (args: Args, result: { alreadyAttached?: boolean }) => Save> = {
  [IPC.SETTINGS_SET]: (a) => ({ replace: true, sent: Object.fromEntries(Object.entries(a).filter(([k]) => k !== 'filePath').map(([k, v]) => [`settings.${k}`, v])) }),
  [IPC.DOC_SET_AGENT_CONFIG]: ({ filePath, ...a }) => ({ replace: true, sent: { [`${filePath}.config`]: a.config ?? a } }),
  [IPC.PROVIDER_ATTACH]: (a) => ({ sent: { [`${a.filePath}.config.providers.${a.provider.id}`]: a.provider } }),
  [IPC.PROVIDER_DETACH]: (a) => ({ sent: { [`${a.filePath}.config.providers.${a.providerId}`]: undefined, [`${a.filePath}.keys.provider:${a.providerId}:apiKey`]: undefined } }),
  [IPC.PROVIDER_CREDENTIAL_SET]: (a) => key(a, `provider:${a.providerId}:apiKey`, a.value),
  [IPC.MCP_ATTACH_SERVER]: (a, r) => ({ sent: r.alreadyAttached ? {} : { [`${a.filePath}.config.mcp.servers.${a.serverConfig.name}`]: { name: a.serverConfig.name, npm_package: a.serverConfig.npmPackage, env_schema: a.serverConfig.envKeys?.map((key) => ({ key })) } } }),
  [IPC.MCP_DETACH_SERVER]: (a) => ({ sent: { [`${a.filePath}.config.mcp.servers.${a.serverName}`]: undefined, [`${a.filePath}.keys.mcp:${a.serverName}`]: undefined } }),
  [IPC.MCP_CREDENTIAL_SET]: (a) => key(a, `mcp:${a.serverName}:${a.envKey}`, a.value),
  [IPC.ADAPTER_ATTACH]: (a, r) => ({ sent: r.alreadyAttached ? {} : { [`${a.filePath}.config.adapters.${a.adapterType}`]: a.config } }),
  [IPC.ADAPTER_DETACH]: (a) => ({ sent: { [`${a.filePath}.config.adapters.${a.adapterType}`]: undefined, [`${a.filePath}.keys.adapter:${a.adapterType}`]: undefined } }),
  [IPC.ADAPTER_CREDENTIAL_SET]: (a) => key(a, `adapter:${a.adapterType}:${a.envKey}`, a.value),
  [IPC.IDENTITY_SET]: (a) => key(a, String(a.purpose), a.value),
  [IPC.IDENTITY_DELETE]: (a) => ({ sent: { [`${a.filePath}.keys.${a.purpose}`]: undefined } }),
  [IPC.IDENTITY_SET_CODE_ACCESS]: (a) => ({ sent: { [`${a.filePath}.keys.${a.purpose}`]: { code_access: a.codeAccess } } }),
}
export const isSave = (channel: string) => channel in SAVES

/** What a save changed that it was not sent, or was sent and did not store. `refused`: nothing may change. */
export function saveProblems(channel: string, args: unknown, openFile: string | null, result: unknown, refused: boolean, before: Stored, after: Stored): string[] {
  const { sent, replace } = refused ? { sent: {}, replace: false } : SAVES[channel]({ filePath: openFile, ...(args as object) } as Args, (result ?? {}) as object)
  const want = new Map(Object.entries(sent).flatMap(([place, value]) => [...flatten(value, place)]))
  // The placeholder of a stored key stands for the key.
  for (const [path, value] of want) if (value === '__redacted__') want.set(path, path.startsWith('settings.') ? before.fields.get(path) : before.fields.get(`settings.providers.${path.split(/provider:|:apiKey/)[1]}.apiKey`))
  const inside = (path: string) => Object.keys(sent).find((place) => path === place || /^[.:]/.test(path.slice(place.length)) && path.startsWith(place))
  const out: string[] = []
  for (const path of new Set([...before.fields.keys(), ...after.fields.keys(), ...want.keys()])) {
    const [was, is] = [before.fields.get(path), after.fields.get(path)]
    const place = inside(path)
    const wanted = want.has(path) ? want.get(path) : place && (sent[place] === undefined || replace) ? undefined : was
    // A default the store adds beside what was sent is fine, a lost or other value is not.
    if (isDeepStrictEqual(is, wanted) || (place && was === undefined && !want.has(path) && sent[place] !== undefined)) continue
    out.push(`${channel} changed ${path.replace(/^.*[\\/](?=[^\\/]*\.adf)/, '')} from ${JSON.stringify(was)} to ${JSON.stringify(is)}${want.has(path) ? `, sent ${JSON.stringify(wanted)}` : ''}`)
  }
  return out
}

/** Stored values the agent's own code may read, but for those the owner allowed. */
export function codeReadable(stored: Stored): string[] {
  return Object.entries(stored.keys).flatMap(([file, keys]) => Object.entries(keys).filter(([, row]) => row.code_access).map(([purpose]) => `${agentName(file)} ${purpose}`))
}
