/**
 * fs_transfer — Transfer files or directories between any two environments:
 * vfs (agent's virtual filesystem in SQLite), isolated container, shared
 * container, or host workspace.
 *
 * `from` and `to` must be different environments.
 */

import { z } from 'zod'
import { zodToJsonSchema } from 'zod-to-json-schema'
// fs/promises throughout: transfers copy whole directory trees, and the sync
// calls ran on the Electron main thread — a large tree froze the UI for the
// duration of the copy.
import {
  writeFile, readFile, mkdir, mkdtemp,
  rm, cp, readdir, lstat,
} from 'fs/promises'
import { join, dirname, relative, resolve, isAbsolute, posix, sep } from 'path'
import { tmpdir } from 'os'
import type { Tool } from '../tool.interface'
import type { AdfWorkspace } from '../../adf/adf-workspace'
import type { ToolResult, ToolProviderFormat } from '../../../shared/types/tool.types'
import type { PodmanService } from '../../services/podman.service'
import { withIsolatedCompute } from './compute-capabilities'
import type { ComputeCapabilities } from './compute-target'
import { ensureHostWorkspace } from '../../services/host-exec.service'
import { skillsRegistryRefusal } from '../../adf/skill-indexer'

const Endpoint = z.enum(['vfs', 'isolated', 'shared', 'host'])
type Endpoint = z.infer<typeof Endpoint>

const InputSchema = z.object({
  from: Endpoint.describe("Source environment: 'vfs', 'isolated', 'shared', or 'host'."),
  to: Endpoint.describe("Destination environment: 'vfs', 'isolated', 'shared', or 'host'."),
  path: z.string().describe('Path of the file or directory to transfer (relative to the environment root).'),
  save_as: z.string().optional().describe('Destination path. Defaults to the source path.'),
})

export class FsTransferTool implements Tool {
  readonly name = 'fs_transfer'
  readonly description =
    "Transfer files or directories between environments: 'vfs' (agent virtual filesystem), " +
    "'isolated' (agent container), 'shared' (shared container), or 'host' (host workspace). " +
    "'from' and 'to' must differ."
  readonly inputSchema = InputSchema
  readonly category = 'filesystem' as const

  private readonly readCapabilities: () => ComputeCapabilities

  /** `capabilities` may be a function: it is then read on every use, so config changes apply live. */
  constructor(
    private podmanService: PodmanService | null,
    capabilities: ComputeCapabilities | (() => ComputeCapabilities),
  ) {
    this.readCapabilities = typeof capabilities === 'function' ? capabilities : () => capabilities
  }

  async execute(input: unknown, workspace: AdfWorkspace): Promise<ToolResult> {
    const { from, to, path, save_as, _authorized, _protection_override } =
      input as z.infer<typeof InputSchema> & { _authorized?: boolean; _protection_override?: boolean }
    let sourcePath: string
    let destPath: string
    try {
      sourcePath = safeRelativePath(path)
      destPath = safeRelativePath(save_as ?? path)
    } catch (err) {
      return { content: err instanceof Error ? err.message : String(err), isError: true }
    }

    if (from === to) {
      return { content: `'from' and 'to' must be different (both are '${from}').`, isError: true }
    }

    const caps = this.readCapabilities()
    const err = this.validateEndpoint(from, caps) ?? this.validateEndpoint(to, caps)
    if (err) return { content: err, isError: true }

    try {
      const tmpDir = await mkdtemp(join(tmpdir(), 'adf-transfer-'))
      try {
        // Materialize source into tmpDir
        await this.pull(from, sourcePath, tmpDir, workspace, caps)
        const payload = await lstat(join(tmpDir, 'payload'))
        if (!payload.isFile() && !payload.isDirectory()) {
          return { content: `Cannot transfer "${sourcePath}": it is a link or a special file.`, isError: true }
        }
        // Push from tmpDir into destination
        const { refused, skipped } = await this.push(to, destPath, tmpDir, workspace, caps, _authorized === true || _protection_override === true)
        if (refused) return refused

        return {
          content: JSON.stringify({
            from, to, path: sourcePath, dest_path: destPath,
            ...(skipped.length > 0 ? { skipped_links: skipped.slice(0, 20), skipped_count: skipped.length } : {}),
          }),
          isError: false,
        }
      } finally {
        await rm(tmpDir, { recursive: true, force: true })
      }
    } catch (err) {
      return {
        content: `fs_transfer error: ${err instanceof Error ? err.message : String(err)}`,
        isError: true,
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Validate that an endpoint is available given agent capabilities
  // ---------------------------------------------------------------------------

  private validateEndpoint(ep: Endpoint, caps: ComputeCapabilities): string | null {
    if (ep === 'vfs') return null
    if (ep === 'isolated' && !caps.hasIsolated)
      return "Target 'isolated' is not available. Set compute.enabled to true."
    if (ep === 'shared' && !caps.hasShared)
      return "Target 'shared' is not available. Ensure Podman is running."
    if (ep === 'host' && !caps.hasHost)
      return "Target 'host' is not available. Ask your principal to grant host access in Agent > Compute."
    return null
  }

  // ---------------------------------------------------------------------------
  // Pull: environment → tmpDir/payload  (file or directory)
  // ---------------------------------------------------------------------------

  private async pull(ep: Endpoint, path: string, tmpDir: string, workspace: AdfWorkspace, caps: ComputeCapabilities): Promise<void> {
    const staging = join(tmpDir, 'payload')

    if (ep === 'vfs') {
      await this.pullVfs(path, staging, workspace)
      return
    }

    if (ep === 'host') {
      const hostPath = containedHostPath(ensureHostWorkspace(caps.agentId), path)
      await cp(hostPath, staging, { recursive: true })
      return
    }

    // Container (isolated or shared).
    // `staging` must NOT exist yet: `podman cp` copies a source *into* an
    // existing directory (yielding payload/<basename>), but onto a
    // non-existent path exactly — a file becomes the file, a directory's
    // contents become the directory. Pre-creating it doubled the name
    // (e.g. screenshots/foo.png/foo.png) on every container → vfs transfer.
    const containerName = this.containerName(ep, caps)
    const containerPath = posix.join(this.containerWorkspaceRoot(ep, caps), path)
    const copy = () => this.podmanService!.copyFromContainer(containerPath, staging, containerName)
    if (ep === 'isolated') await withIsolatedCompute(this.podmanService!, caps, false, copy)
    else await copy()
  }

  // ---------------------------------------------------------------------------
  // Push: tmpDir/payload → environment  (file or directory)
  // ---------------------------------------------------------------------------

  private async push(
    ep: Endpoint, destPath: string, tmpDir: string, workspace: AdfWorkspace, caps: ComputeCapabilities, bypassReadOnly: boolean,
  ): Promise<{ refused?: ToolResult; skipped: string[] }> {
    const staging = join(tmpDir, 'payload')

    if (ep === 'vfs') {
      return this.pushVfs(destPath, staging, workspace, bypassReadOnly)
    }

    if (ep === 'host') {
      const hostDest = containedHostPath(ensureHostWorkspace(caps.agentId), destPath)
      await mkdir(dirname(hostDest), { recursive: true })
      await cp(staging, hostDest, { recursive: true })
      return { skipped: [] }
    }

    // Container (isolated or shared).
    // For directories copy `payload/.` (contents) so the tree lands at
    // containerDest whether or not it already exists; a bare `payload` would
    // nest as containerDest/payload/... when the destination directory exists.
    const containerName = this.containerName(ep, caps)
    const containerDest = posix.join(this.containerWorkspaceRoot(ep, caps), destPath)
    const source = (await lstat(staging)).isDirectory() ? `${staging}${sep}.` : staging
    const copy = () => this.podmanService!.copyToContainer(source, containerDest, containerName)
    if (ep === 'isolated') await withIsolatedCompute(this.podmanService!, caps, false, copy)
    else await copy()
    return { skipped: [] }
  }

  // ---------------------------------------------------------------------------
  // VFS helpers (handle both files and "directories" via path prefix)
  // ---------------------------------------------------------------------------

  private async pullVfs(path: string, staging: string, workspace: AdfWorkspace): Promise<void> {
    // Try single file first
    const data = workspace.readFileBuffer(path)
    if (data) {
      await mkdir(dirname(staging), { recursive: true })
      await writeFile(staging, data)
      return
    }

    // Treat as directory prefix — collect all files under path/
    const prefix = path.endsWith('/') ? path : path + '/'
    const matched = workspace.listFilePage(prefix, undefined).files
    if (matched.length === 0) {
      throw new Error(`No file or directory found in VFS at "${path}"`)
    }

    await mkdir(staging, { recursive: true })
    for (const f of matched) {
      const relPath = f.path.slice(prefix.length)
      const buf = workspace.readFileBuffer(f.path)
      if (buf) {
        const dest = join(staging, relPath)
        await mkdir(dirname(dest), { recursive: true })
        await writeFile(dest, buf)
      }
    }
  }

  /**
   * Checks every path before the first write, so a refusal changes nothing.
   * One read-only file can be approved like an fs_write; a folder cannot,
   * because its contents may change between the question and the answer.
   */
  private async pushVfs(destPath: string, staging: string, workspace: AdfWorkspace, bypassReadOnly: boolean): Promise<{ refused?: ToolResult; skipped: string[] }> {
    const files: Array<{ vfsPath: string; source: string }> = []
    const skipped: string[] = []
    const single = (await lstat(staging)).isFile()
    if (single) files.push({ vfsPath: destPath, source: staging })
    else await this.walkDir(staging, destPath.replace(/\/$/, ''), files, skipped)

    for (const { vfsPath } of files) {
      const refusal = skillsRegistryRefusal(vfsPath, 'write')
      if (refusal) return { refused: { content: refusal, isError: true }, skipped }
    }
    const readOnly = bypassReadOnly ? [] : files.map((f) => f.vfsPath).filter((p) => workspace.getFileProtection(p) === 'read_only')
    if (readOnly.length > 0) {
      const names = readOnly.slice(0, 5).map((p) => `"${p}"`).join(', ') + (readOnly.length > 5 ? ` and ${readOnly.length - 5} more` : '')
      return {
        skipped,
        refused: {
          content: `Cannot write to ${names}: read-only. Nothing was transferred.`,
          isError: true,
          ...(single ? {
            protection: {
              kind: 'file_protection' as const, target: destPath, level: 'read_only' as const,
              description: `Overwrite "${destPath}" — file is read-only`,
            },
          } : {}),
        },
      }
    }

    for (const { vfsPath, source } of files) {
      workspace.writeFileBuffer(vfsPath, await readFile(source), workspace.getMimeType(vfsPath))
    }
    return { skipped }
  }

  /**
   * Regular files under `dir`, in readdir order. Anything else is skipped: the
   * environment made this tree, and reading a link here would follow it on the
   * runtime's own computer.
   */
  private async walkDir(dir: string, vfsDir: string, files: Array<{ vfsPath: string; source: string }>, skipped: string[]): Promise<void> {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const source = join(dir, entry.name)
      const vfsPath = `${vfsDir}/${entry.name}`
      if (entry.isDirectory()) await this.walkDir(source, vfsPath, files, skipped)
      else if (entry.isFile()) files.push({ vfsPath, source })
      else skipped.push(vfsPath)
    }
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  private containerName(ep: 'isolated' | 'shared', caps: ComputeCapabilities): string {
    return ep === 'isolated' ? caps.isolatedContainerName! : 'adf-mcp'
  }

  private containerWorkspaceRoot(ep: 'isolated' | 'shared', caps: ComputeCapabilities): string {
    return ep === 'isolated' ? '/workspace' : `/workspace/${caps.agentId}`
  }

  toProviderFormat(): ToolProviderFormat {
    return {
      name: this.name,
      description: this.description,
      input_schema: zodToJsonSchema(this.inputSchema) as Record<string, unknown>
    }
  }
}

function safeRelativePath(value: string): string {
  if (!value || value.includes('\0') || value.startsWith('/') || value.startsWith('\\')) {
    throw new Error('Transfer paths must be non-empty paths relative to the selected environment.')
  }
  const normalized = posix.normalize(value.replace(/\\/g, '/'))
  if (normalized === '..' || normalized.startsWith('../')) {
    throw new Error('Transfer paths may not escape the selected environment.')
  }
  return normalized
}

function containedHostPath(root: string, relativePath: string): string {
  const candidate = resolve(root, relativePath)
  const fromRoot = relative(root, candidate)
  if (fromRoot === '..' || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot)) {
    throw new Error('Transfer path escapes the host workspace.')
  }
  return candidate
}
