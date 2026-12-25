/**
 * Which agent files carry credentials for an MCP server, a channel adapter
 * or a provider: the Settings pages' "agents using this" lists.
 *
 * Shared by Studio's *_CREDENTIAL_LIST_FILES handlers and the daemon's
 * /credentials/* routes. Metadata only: each entry names the credential keys
 * a file holds (`populatedKeys`), never their values. Reads go through the
 * readonly AdfDatabase.peek* helpers, so no file is opened for writing.
 *
 * Files come from `knownFiles` (the agents the host has open) first, then a
 * walk of each tracked directory, depth 0..3, skipping dot folders and
 * node_modules. A file is listed once. Files and folders that cannot be read
 * are skipped.
 *
 * Directories are read asynchronously and the walk yields to the event loop
 * after every file, so a scan of a large tracked tree never blocks other
 * clients or the agents. Each file's peek (a short readonly SQLite open) is
 * the only synchronous step between yields.
 */

import { readdir } from 'fs/promises'
import { basename, join } from 'path'
import { AdfDatabase } from '../adf/adf-database'
import { mayBorrowAppKey } from '../providers/provider-factory'
import { redactUrl } from '../runtime/effective-runtime'
import type { ProviderConfig, ProviderCredentialFileInfo } from '../../shared/types/ipc.types'

export interface CredentialFileInfo {
  filePath: string
  fileName: string
  hasCredentials: boolean
  populatedKeys: string[]
}

export interface CredentialFileSources {
  /** Files the host has open (foreground, background, loaded): checked first. */
  knownFiles: string[]
  /** settings.trackedDirectories. */
  trackedDirs: string[]
}

/** One file's entry, or null when it neither holds credentials nor references the target. Throws on an unreadable file. */
type FileCheck<T> = (filePath: string) => T | null

const MAX_DEPTH = 3
const isAdf = (e: { isFile(): boolean; name: string }) => e.isFile() && e.name.endsWith('.adf')
const isWalkable = (e: { isDirectory(): boolean; name: string }) => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules'

const yieldToEventLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

async function collect<T>(sources: CredentialFileSources, check: FileCheck<T>): Promise<T[]> {
  const results: T[] = []
  const seen = new Set<string>()
  const checkFile = async (filePath: string): Promise<void> => {
    if (seen.has(filePath)) return
    seen.add(filePath)
    try {
      const entry = check(filePath)
      if (entry) results.push(entry)
    } catch {
      // Skip files that can't be read
    }
    await yieldToEventLoop()
  }

  for (const filePath of sources.knownFiles) await checkFile(filePath)

  for (const dir of sources.trackedDirs) {
    // An unreadable directory stops this tracked root's walk where it is;
    // files already found are kept.
    try {
      const scanFiles = async (dirPath: string, depth: number): Promise<void> => {
        if (depth > MAX_DEPTH) return
        const entries = await readdir(dirPath, { withFileTypes: true })
        for (const e of entries) {
          if (isAdf(e)) {
            await checkFile(join(dirPath, e.name))
          } else if (isWalkable(e)) {
            await scanFiles(join(dirPath, e.name), depth + 1)
          }
        }
      }
      await scanFiles(dir, 0)
    } catch {
      // Skip dirs that can't be read
    }
  }
  return results
}

/** `mcp:<serverName>:*` credentials, else the server named in the config. */
function mcpCheck(args: { serverName: string }): FileCheck<CredentialFileInfo> {
  const prefix = `mcp:${args.serverName}:`
  return (filePath) => {
    // Env credentials only: the server's sealed OAuth token (`oauth`) and
    // credential files (`file:<path>`) share the prefix.
    const populatedKeys = AdfDatabase.peekIdentityPurposes(filePath, prefix)
      .map((p) => p.slice(prefix.length))
      .filter((key) => key !== 'oauth' && !key.startsWith('file:'))

    // Include if file has stored credentials for this server
    if (populatedKeys.length > 0) {
      return { filePath, fileName: basename(filePath), hasCredentials: true, populatedKeys }
    }

    // Also include if the file references this MCP server in its config (even without creds yet)
    const mcpNames = AdfDatabase.peekMcpServerNames(filePath)
    if (mcpNames.includes(args.serverName)) {
      return { filePath, fileName: basename(filePath), hasCredentials: false, populatedKeys: [] }
    }
    return null
  }
}

/** `adapter:<type>:*` credentials, else the adapter configured. */
function adapterCheck(adapterType: string): FileCheck<CredentialFileInfo> {
  const prefix = `adapter:${adapterType}:`
  return (filePath) => {
    const purposes = AdfDatabase.peekIdentityPurposes(filePath, prefix)
    const populatedKeys = purposes.map((p) => p.slice(prefix.length))

    // Include if file has stored credentials for this adapter
    if (populatedKeys.length > 0) {
      return { filePath, fileName: basename(filePath), hasCredentials: true, populatedKeys }
    }

    // Also include if the file references this adapter type in its config
    const adapterTypes = AdfDatabase.peekAdapterTypes(filePath)
    if (adapterTypes.includes(adapterType)) {
      return { filePath, fileName: basename(filePath), hasCredentials: false, populatedKeys: [] }
    }
    return null
  }
}

/** `provider:<id>:*` credentials, else a copy of the provider in the config. */
function providerCheck(providerId: string, app: ProviderConfig | undefined): FileCheck<ProviderCredentialFileInfo> {
  const prefix = `provider:${providerId}:`
  return (filePath) => {
    const purposes = AdfDatabase.peekIdentityPurposes(filePath, prefix)
    const populatedKeys = purposes.map((p) => p.slice(prefix.length))
    // The agent's copy of the provider (no secrets): the renderer compares
    // it to the app values to tell a real override from Studio's unchanged
    // copy-on-create.
    const copy = AdfDatabase.peekProviderConfig(filePath, providerId)
    const providerConfig = copy
      ? { defaultModel: copy.defaultModel, params: copy.params, requestDelayMs: copy.requestDelayMs }
      : undefined
    const otherAddress = copy && app && !mayBorrowAppKey(copy, app) ? redactUrl(copy.baseUrl) ?? copy.type : undefined

    if (populatedKeys.length > 0) {
      return { filePath, fileName: basename(filePath), hasCredentials: true, populatedKeys, providerConfig, otherAddress }
    }

    // Also include if the file references this provider in its config
    if (copy) {
      return { filePath, fileName: basename(filePath), hasCredentials: false, populatedKeys: [], providerConfig, otherAddress }
    }
    return null
  }
}

/** Files holding `mcp:<serverName>:*` credentials or naming the server in their config. */
export async function listMcpCredentialFiles(
  args: { serverName: string },
  sources: CredentialFileSources,
): Promise<{ files: CredentialFileInfo[] }> {
  return { files: await collect(sources, mcpCheck(args)) }
}

/** Files holding `adapter:<type>:*` credentials or configuring the adapter. */
export async function listAdapterCredentialFiles(adapterType: string, sources: CredentialFileSources): Promise<{ files: CredentialFileInfo[] }> {
  return { files: await collect(sources, adapterCheck(adapterType)) }
}

/** Files holding `provider:<id>:*` credentials or a copy of the provider in their config. */
export async function listProviderCredentialFiles(providerId: string, sources: CredentialFileSources, app?: ProviderConfig): Promise<{ files: ProviderCredentialFileInfo[] }> {
  return { files: await collect(sources, providerCheck(providerId, app)) }
}
