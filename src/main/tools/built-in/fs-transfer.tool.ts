/**
 * fs_transfer — Transfer files or directories between any two environments:
 * vfs (agent's virtual filesystem in SQLite), isolated container, shared
 * container, host workspace, or an external target by its alias.
 *
 * `from` and `to` must be different environments. Every one except vfs must be
 * a target this agent may use, as for compute_exec. An external target also
 * needs the permission compute_exec has: writing a file there can do what a
 * command can.
 */

import { createHash, randomUUID } from 'crypto'
import { createReadStream } from 'fs'
import { z } from 'zod'
import { zodToJsonSchema } from 'zod-to-json-schema'
// fs/promises throughout: transfers copy whole directory trees, and the sync
// calls ran on the Electron main thread — a large tree froze the UI for the
// duration of the copy.
import {
  writeFile, readFile, mkdir, mkdtemp,
  rm, cp, readdir, lstat, realpath, unlink,
} from 'fs/promises'
import { join, dirname, relative, resolve, isAbsolute, posix, sep } from 'path'
import { homedir, tmpdir } from 'os'
import type { ApprovalSubject, Tool, ToolCallContext } from '../tool.interface'
import type { AdfWorkspace } from '../../adf/adf-workspace'
import type { ToolResult, ToolProviderFormat } from '../../../shared/types/tool.types'
import type { PodmanService } from '../../services/podman.service'
import { describeNotReady, describeNotReadyToOwner, withIsolatedCompute } from './compute-capabilities'
import {
  availableTargets, externalTarget, machine, ownerUnavailableTargetMessage, quotedShort, registeredNote, unavailableTargetMessage, type ComputeCapabilities,
} from './compute-target'
import type { ExecutionTarget } from '../../../shared/types/compute.types'
import { ensureHostWorkspace, hostWorkspacePath } from '../../services/host-exec.service'
import { ExternalExecutionService } from '../../services/external-execution.service'
import type { CopyReport } from '../../services/copy-archive'
import { formatSize } from './mime-utils'
import { skillsRegistryRefusal } from '../../adf/skill-indexer'

const BUILT_IN_ENDPOINTS = ['vfs', 'isolated', 'shared', 'host'] as const
const EXTERNAL_COPY_TIMEOUT_MS = 120_000

const BASE_DESCRIPTION =
  "Transfer files or directories between environments: 'vfs' (agent virtual filesystem), " +
  "'isolated' (agent container), 'shared' (shared container), or 'host' (host workspace). " +
  "'from' and 'to' must differ."

const inputSchemaFor = <T extends z.ZodType<string>>(endpoint: T) => z.object({
  from: endpoint.describe("Source environment: 'vfs', 'isolated', 'shared', or 'host'."),
  to: endpoint.describe("Destination environment: 'vfs', 'isolated', 'shared', or 'host'."),
  path: z.string().describe('Path of the file or directory to transfer (relative to the environment root).'),
  save_as: z.string().optional().describe('Destination path. Defaults to the source path.'),
})

/** What a call is checked against. The model is shown the names (toProviderFormat);
 *  a name that is not one of them is refused in plain words by `transfer`. */
const InputSchema = inputSchemaFor(z.string())
type TransferInput = z.infer<typeof InputSchema>

/** The part of ExternalExecutionService this tool uses. */
export type ExternalCopier = Pick<ExternalExecutionService, 'copyTo' | 'copyFrom'>

/** Why a read-only file may be overwritten: authorized code, or a person approved this one file. */
type ReadOnlyBypass = 'authorized' | 'approved' | null

/** What an approval covers. */
interface Covers {
  /** Use of an external target. */
  external: boolean
  /** Overwriting the one read-only file at the destination. */
  readOnly: boolean
}
const NOTHING: Covers = { external: false, readOnly: false }
const MAX_OPEN_QUESTIONS = 200
/** Questions about one call whose source is different after every yes. */
const MAX_SOURCE_QUESTIONS = 3

/** One transfer with its paths normalised. */
interface Transfer { from: string; to: string; sourcePath: string; destPath: string }

/** What a person was asked, kept for the approved run that may follow. */
interface Question {
  transfer: Transfer
  /** What the target names stood for. */
  caps: ComputeCapabilities
  /** What the question named. */
  covers: Covers
  /** Of the source, when it was read before the question. */
  digest?: string
  /** How often the source changed after a question about this call. */
  changes: number
}

/** A source as it was copied, for the question about it. */
interface Staged { digest: string; folder: boolean; files: number; bytes: number; links: number }

/** On whose authority a transfer runs. Set by the runtime, never from a call's input. */
interface TransferAuthority {
  /** The owner's own request (runOwnerFsTransfer). */
  owner?: boolean
  /** Authorized code. */
  authorized?: boolean
  /** A person approved this call: the question they answered, if it is known. */
  approved?: string | true
  signal?: AbortSignal
}

export class FsTransferTool implements Tool {
  readonly name = 'fs_transfer'
  readonly inputSchema = InputSchema
  readonly category = 'filesystem' as const

  private readonly readCapabilities: (loopName?: string) => ComputeCapabilities
  /** By ProtectionDenial.request. Each is used once. A restart forgets them, and then asks again. */
  private readonly questions = new Map<string, Question>()
  /** A request is `<session>:<number>`: it tells why a question is not known any more. */
  private readonly session = randomUUID()
  private lastQuestion = 0
  private lastDropped = 0

  /** `capabilities` may be a function: it is then read on every use, so config changes apply live.
   *  It gets the name of the loop that makes the call. */
  constructor(
    private podmanService: PodmanService | null,
    capabilities: ComputeCapabilities | ((loopName?: string) => ComputeCapabilities),
    private external: ExternalCopier = new ExternalExecutionService(),
  ) {
    this.readCapabilities = typeof capabilities === 'function' ? capabilities : () => capabilities
  }

  get description(): string {
    const names = this.externalNames()
    return names.length === 0 ? BASE_DESCRIPTION
      : `${BASE_DESCRIPTION} Also available: ${names.join(', ')} (paths are relative to the target's working directory).`
  }

  private externalNames(): string[] {
    const caps = this.readCapabilities()
    return usableTargets(caps).filter((name) => externalTarget(name, caps))
  }

  /** For the question an owner gets when fs_transfer itself is restricted. */
  approvalSubject(workspace: AdfWorkspace): (input: unknown) => ApprovalSubject {
    const caps = structuredClone(this.readCapabilities(workspace.getLoopName?.()))
    return (input) => {
      try {
        const { from, to, path, save_as } = InputSchema.parse(input)
        const missing = [from, to].find((ep) => this.validateEndpoint(ep, caps))
        if (missing) return { description: `${quotedShort(missing)} is not available, so this transfer cannot run.`, binding: 'unavailable' }
        const transfer = { from, to, sourcePath: safeRelativePath(path), destPath: safeRelativePath(save_as ?? path) }
        return {
          description: describeTransfer(transfer, caps, replacesReadOnly(transfer, workspace)),
          binding: JSON.stringify([from, to].map((ep) => externalTarget(ep, caps) ?? ep)),
        }
      } catch {
        return { description: 'The arguments are not valid, so this transfer cannot run.', binding: 'unavailable' }
      }
    }
  }

  async execute(input: unknown, workspace: AdfWorkspace, context?: ToolCallContext): Promise<ToolResult> {
    const { _authorized, _protection_override, ...request } =
      input as TransferInput & { _authorized?: boolean; _protection_override?: string | boolean }
    return this.transfer(request, workspace, {
      authorized: _authorized === true, approved: _protection_override || undefined, signal: context?.signal,
    })
  }

  /** For `execute` and runOwnerFsTransfer only: `authority` is not checked here. */
  async transfer({ from, to, path, save_as }: TransferInput, workspace: AdfWorkspace, authority: TransferAuthority): Promise<ToolResult> {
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

    const readCaps = () => this.readCapabilities(workspace.getLoopName?.())
    const caps = readCaps()
    const err = this.validateEndpoint(from, caps, authority) ?? this.validateEndpoint(to, caps, authority)
    if (err) return { content: err, isError: true }
    if (to === 'vfs') {
      // Before anyone is asked to approve a write that cannot happen.
      const refusal = skillsRegistryRefusal(destPath, 'write')
      if (refusal) return { content: refusal, isError: true }
    }
    const transfer: Transfer = { from, to, sourcePath, destPath }
    const approval = this.approval(authority.approved, transfer, caps)
    let { covers, note, changes } = approval
    let denied = this.externalAccess(transfer, caps, authority, covers)
    // An external source is not read before the owner agrees to use it. Any
    // other source is read first, so that the approval holds for its content only.
    if (denied && (!denied.protection || externalTarget(from, caps))) {
      return this.ask(denied, transfer, caps, workspace, { note, changes })
    }
    const startedAt = Date.now()
    const localPaths: Array<[path: string, shown: string]> = [[tmpdir(), '<temp>'], [homedir(), '<home>']]
    if (from === 'host' || to === 'host') localPaths.unshift([hostWorkspacePath(caps.agentId), '<host workspace>'])
    const done = (result: ToolResult): ToolResult => {
      if (authority.owner) logOwnerTransfer(transfer, caps, result, Date.now() - startedAt)
      return result
    }

    /** Again, right before the first write: a copy takes long enough for the owner to change the setup. */
    const recheck = (): ComputeCapabilities => {
      if (authority.signal?.aborted) throw new Error('Interrupted. Nothing was written.')
      const now = readCaps()
      const reason = this.validateEndpoint(from, now, authority) ?? this.validateEndpoint(to, now, authority)
        ?? this.externalAccess(transfer, now, authority, covers)?.content
        ?? [from, to].filter((ep) => !sameTarget(externalTarget(ep, caps), externalTarget(ep, now)))
          .map((ep) => `Target '${ep}' was changed.`)[0]
      if (reason) throw new Error(`The compute settings changed during the copy. Nothing was written. ${reason}`)
      return now
    }

    try {
      const tmpDir = await mkdtemp(join(tmpdir(), 'adf-transfer-'))
      localPaths.unshift([join(tmpDir, 'payload'), '<local copy>'], [tmpDir, '<local copy>'])
      try {
        // Materialize source into tmpDir
        const links: CopyReport = { skipped: [], skippedCount: 0 }
        await this.pull(from, sourcePath, tmpDir, workspace, caps, links, authority)
        const payload = await lstat(join(tmpDir, 'payload'))
        if (!payload.isFile() && !payload.isDirectory()) {
          return done({ content: `Cannot transfer "${sourcePath}": it is a link or a special file.`, isError: true })
        }
        // The environment made this tree. A link in it would be followed on the
        // runtime's own computer, or by the destination.
        if (from !== 'vfs' && payload.isDirectory()) await removeLinks(join(tmpDir, 'payload'), '', links)

        let inspected: Omit<Staged, 'links'> | undefined
        const staged = async (): Promise<Staged> =>
          ({ ...(inspected ??= await inspect(join(tmpDir, 'payload'), authority.signal)), links: links.skippedCount })
        if (covers !== NOTHING && approval.digest && (await staged()).digest !== approval.digest) {
          covers = NOTHING
          changes++
          note = 'The source changed after the last question.'
          denied = this.externalAccess(transfer, caps, authority, covers)
        }
        if (denied) return this.ask(denied, transfer, caps, workspace, { note, changes, staged: await staged() })

        // Push from tmpDir into destination
        const bypass = authority.authorized ? 'authorized' : covers.readOnly ? 'approved' : null
        const refused = await this.push(to, destPath, tmpDir, workspace, recheck, bypass, links, authority)
        if (refused) {
          if (authority.owner || !refused.protection) return done(refused)
          // The file became read-only after the person was asked about the
          // target: ask again, and name both.
          const both = this.externalAccess(transfer, caps, authority, NOTHING)
          return this.ask(both ?? refused, transfer, caps, workspace, { note, changes, staged: await staged() })
        }

        return done({
          content: JSON.stringify({
            from, to, path: sourcePath, dest_path: destPath,
            ...(links.skippedCount > 0 ? {
              skipped_links: links.skipped.slice(0, 20).map((rel) => posix.join(destPath, rel)), skipped_count: links.skippedCount,
            } : {}),
          }),
          isError: false,
        })
      } catch (err) {
        // While the folder exists: its real path is replaced too.
        throw new Error(await withoutLocalPaths(err, localPaths))
      } finally {
        await rm(tmpDir, { recursive: true, force: true })
      }
    } catch (err) {
      return done({ content: `fs_transfer error: ${await withoutLocalPaths(err, localPaths)}`, isError: true })
    }
  }

  // ---------------------------------------------------------------------------
  // Validate that an endpoint is available given agent capabilities
  // ---------------------------------------------------------------------------

  private validateEndpoint(ep: string, caps: ComputeCapabilities, { owner }: TransferAuthority = {}): string | null {
    if (ep === 'vfs' || availableTargets(caps).includes(ep)) return null
    return owner ? ownerUnavailableTargetMessage(ep, caps, ['vfs', ...availableTargets(caps)])
      : unavailableTargetMessage(ep, caps, ['vfs', ...usableTargets(caps)])
  }

  /**
   * A transfer that touches an external target needs what a command there
   * needs. The approval is the one a protected file asks for, so every caller
   * that can ask the owner (turn, task, code, shell, side loop) already does,
   * and one that cannot gets the refusal.
   */
  private externalAccess(
    { from, to, sourcePath, destPath }: Transfer,
    caps: ComputeCapabilities, authority: TransferAuthority, covers: Covers,
  ): ToolResult | null {
    const external = [from, to].filter((ep) => externalTarget(ep, caps))
    if (external.length === 0 || authority.owner) return null
    const { enabled, restricted } = caps.computeExec ?? { enabled: true, restricted: true }
    // As for compute_exec itself: authorized code may call it restricted, on or off.
    if (authority.authorized && restricted) return null
    const names = external.map((ep) => `'${ep}'`).join(' and ')
    if (!enabled) {
      return { content: `fs_transfer cannot use ${names}: compute_exec is disabled for you. Ask your principal to enable it.`, isError: true }
    }
    if (!restricted || covers.external) return null

    return {
      content: `fs_transfer needs the owner's approval to use ${names}, because compute_exec is restricted. Nothing was transferred.`,
      isError: true,
      protection: {
        kind: 'config_lock',
        target: `${machine(to, caps)}: ${fullPath(to, destPath, caps)} from ${machine(from, caps)}: ${fullPath(from, sourcePath, caps)}`,
        level: 'restricted',
      },
    }
  }

  /** What an approval covers now, and why it covers nothing if it was given for something else. */
  private approval(
    approved: TransferAuthority['approved'], transfer: Transfer, caps: ComputeCapabilities,
  ): { covers: Covers; digest?: string; note?: string; changes: number } {
    if (!approved) return { covers: NOTHING, changes: 0 }
    const question = approved === true ? undefined : this.questions.get(approved)
    if (approved === true || !question) return { covers: NOTHING, note: `Asked again: ${this.whyUnknown(approved)}`, changes: 0 }
    this.questions.delete(approved)
    const { changes } = question
    const { from, to, sourcePath, destPath } = transfer
    if ([from, to].some((ep) => !sameTarget(externalTarget(ep, question.caps), externalTarget(ep, caps)))) {
      return { covers: NOTHING, note: 'A target changed after the last question.', changes }
    }
    const asked = question.transfer
    const sameSource = asked.from === from && asked.sourcePath === sourcePath
    const sameDest = asked.to === to && asked.destPath === destPath
    return {
      covers: {
        // Arguments the owner edited are what the owner approved.
        external: question.covers.external || !sameSource || !sameDest,
        // But the owner may not know that the file named instead is read-only.
        readOnly: question.covers.readOnly && sameDest,
      },
      digest: sameSource ? question.digest : undefined,
      changes: sameSource ? changes : 0,
    }
  }

  private whyUnknown(approved: string | true): string {
    if (approved === true) return 'the approval does not say what it was given for.'
    const [session, number] = approved.split(':')
    if (session !== this.session) return 'the agent was restarted after the last question.'
    return Number(number) <= this.lastDropped
      ? `the last question was dropped, because ${MAX_OPEN_QUESTIONS} newer ones were open.`
      : 'the last question was already answered.'
  }

  /** Turn a denial into a question to the owner. The approved run brings its `request` back. */
  private ask(
    denial: ToolResult, transfer: Transfer, caps: ComputeCapabilities, workspace: AdfWorkspace,
    { note, changes, staged }: { note?: string; changes: number; staged?: Staged },
  ): ToolResult {
    if (!denial.protection) return denial
    if (changes >= MAX_SOURCE_QUESTIONS) {
      return {
        content: `The source changed after each of ${changes} approvals, so the owner is not asked again. Nothing was transferred. Copy "${transfer.sourcePath}" to a path that nothing writes to and transfer that.`,
        isError: true,
      }
    }
    const readOnly = replacesReadOnly(transfer, workspace)
    const request = `${this.session}:${++this.lastQuestion}`
    this.questions.set(request, {
      transfer, caps, covers: { external: denial.protection.kind === 'config_lock', readOnly }, digest: staged?.digest, changes,
    })
    if (this.questions.size > MAX_OPEN_QUESTIONS) {
      const oldest = this.questions.keys().next().value!
      this.questions.delete(oldest)
      this.lastDropped = Number(oldest.split(':')[1])
    }
    const usesExternal = externalTarget(transfer.from, caps) || externalTarget(transfer.to, caps)
    const source = describeSource(staged)
    const description = usesExternal ? describeTransfer(transfer, caps, readOnly, source) : `${denial.protection.description}. ${source}`
    return {
      ...denial,
      content: [note, denial.content].filter(Boolean).join(' '),
      protection: { ...denial.protection, description: [note, description].filter(Boolean).join(' '), request },
    }
  }

  // ---------------------------------------------------------------------------
  // Pull: environment → tmpDir/payload  (file or directory)
  // ---------------------------------------------------------------------------

  private async pull(
    ep: string, path: string, tmpDir: string, workspace: AdfWorkspace, caps: ComputeCapabilities, links: CopyReport,
    { owner, signal }: TransferAuthority,
  ): Promise<void> {
    const staging = join(tmpDir, 'payload')

    if (ep === 'vfs') {
      await this.pullVfs(path, staging, workspace)
      return
    }

    if (ep === 'host') return pullHost(ensureHostWorkspace(caps.agentId), path, staging, links)

    const target = externalTarget(ep, caps)
    if (target) {
      addLinks(links, await this.external.copyFrom(target, path, staging, { signal, timeoutMs: EXTERNAL_COPY_TIMEOUT_MS }))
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
    const copy = () => this.podmanService!.copyFromContainer(containerPath, staging, containerName, signal)
    if (ep === 'isolated') await withIsolatedCompute(this.podmanService!, caps, false, copy, owner ? describeNotReadyToOwner : describeNotReady)
    else await copy()
  }

  // ---------------------------------------------------------------------------
  // Push: tmpDir/payload → environment  (file or directory)
  // ---------------------------------------------------------------------------

  /** `recheck` returns the current capabilities, or throws when the transfer is no longer allowed. */
  private async push(
    ep: string, destPath: string, tmpDir: string, workspace: AdfWorkspace, recheck: () => ComputeCapabilities,
    bypass: ReadOnlyBypass, links: CopyReport, { owner, signal }: TransferAuthority,
  ): Promise<ToolResult | null> {
    const staging = join(tmpDir, 'payload')
    const isDirectory = (await lstat(staging)).isDirectory()
    const caps = recheck()

    if (ep === 'vfs') return this.pushVfs(destPath, staging, workspace, bypass, owner)

    const target = externalTarget(ep, caps)
    if (target) {
      addLinks(links, await this.external.copyTo(target, staging, destPath, { signal, timeoutMs: EXTERNAL_COPY_TIMEOUT_MS }))
      return null
    }

    if (ep === 'host') {
      const hostDest = await realContainedPath(ensureHostWorkspace(caps.agentId), destPath)
      await mkdir(dirname(hostDest), { recursive: true })
      await cp(staging, hostDest, { recursive: true })
      return null
    }

    // Container (isolated or shared).
    // For directories copy `payload/.` (contents) so the tree lands at
    // containerDest whether or not it already exists; a bare `payload` would
    // nest as containerDest/payload/... when the destination directory exists.
    const containerName = this.containerName(ep, caps)
    const containerDest = posix.join(this.containerWorkspaceRoot(ep, caps), destPath)
    const source = isDirectory ? `${staging}${sep}.` : staging
    const copy = () => this.podmanService!.copyToContainer(source, containerDest, containerName, signal)
    // Bringing the isolated container up can take minutes, so check once more.
    if (ep === 'isolated') await withIsolatedCompute(this.podmanService!, caps, false, () => { recheck(); return copy() }, owner ? describeNotReadyToOwner : describeNotReady)
    else await copy()
    return null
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
        try {
          // The agent chose this name: 'x/../../y' is a valid file name in the VFS.
          const dest = containedHostPath(staging, relPath)
          await mkdir(dirname(dest), { recursive: true })
          await writeFile(dest, buf)
        } catch (err) {
          throw new Error(`Cannot copy "${f.path}": ${err instanceof Error ? err.message : String(err)}`)
        }
      }
    }
  }

  /**
   * Checks every path before the first write, so a refusal changes nothing.
   * One read-only file can be approved like an fs_write; a folder cannot,
   * because its contents may change between the question and the answer. An
   * approval to use an external target therefore covers no read-only folder.
   */
  private async pushVfs(destPath: string, staging: string, workspace: AdfWorkspace, bypass: ReadOnlyBypass, owner = false): Promise<ToolResult | null> {
    const files: Array<{ vfsPath: string; source: string }> = []
    const target = destPath.replace(/\/$/, '')
    const single = (await lstat(staging)).isFile()
    if (single && target === '.') {
      return { content: owner ? 'A single file needs a file name at the destination, as in vfs:notes/a.md.' : "A single file needs a file name: set 'save_as'.", isError: true }
    }
    if (single) files.push({ vfsPath: target, source: staging })
    else await this.walkDir(staging, target === '.' ? '' : `${target}/`, files)

    for (const { vfsPath } of files) {
      const refusal = skillsRegistryRefusal(vfsPath, 'write')
      if (refusal) return { content: refusal, isError: true }
    }
    const mayOverwrite = bypass === 'authorized' || (bypass === 'approved' && single)
    const isReadOnly = (path: string): boolean => workspace.getFileProtection(path) === 'read_only'
    const readOnly = mayOverwrite ? [] : files.map((f) => f.vfsPath).filter(isReadOnly)
    if (readOnly.length > 0) {
      const names = readOnly.slice(0, 5).map((p) => `"${p}"`).join(', ') + (readOnly.length > 5 ? ` and ${readOnly.length - 5} more` : '')
      return {
        content: `Cannot write to ${names}: read-only. Nothing was transferred.`,
        isError: true,
        ...(single ? {
          protection: {
            kind: 'file_protection' as const, target, level: 'read_only' as const,
            description: `Overwrite ${quotedShort(target)} — file is read-only`,
          },
        } : {}),
      }
    }

    for (const [written, { vfsPath, source }] of files.entries()) {
      const data = await readFile(source)
      // Asked again right before the write: protection may have changed since.
      const readOnlyNow = isReadOnly(vfsPath)
      if (readOnlyNow && !mayOverwrite) {
        return { content: `Stopped at "${vfsPath}": it became read-only. ${written} of ${files.length} files were written.`, isError: true }
      }
      workspace.writeFileBuffer(vfsPath, data, workspace.getMimeType(vfsPath))
      if (readOnlyNow) {
        workspace.insertLog?.('warn', 'protection', 'bypass', vfsPath,
          `Wrote protected read-only file "${vfsPath}" with fs_transfer — ${bypass === 'approved' ? 'human-approved override' : 'authorized code bypass'}`)
      }
    }
    return null
  }

  /** Regular files under `dir`, in readdir order. Links are already gone (removeLinks). */
  private async walkDir(dir: string, vfsPrefix: string, files: Array<{ vfsPath: string; source: string }>): Promise<void> {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const source = join(dir, entry.name)
      const vfsPath = vfsPrefix + entry.name
      if (entry.isDirectory()) await this.walkDir(source, `${vfsPath}/`, files)
      else if (entry.isFile()) files.push({ vfsPath, source })
    }
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  private containerName(ep: string, caps: ComputeCapabilities): string {
    return ep === 'isolated' ? caps.isolatedContainerName! : 'adf-mcp'
  }

  private containerWorkspaceRoot(ep: string, caps: ComputeCapabilities): string {
    return ep === 'isolated' ? '/workspace' : `/workspace/${caps.agentId}`
  }

  toProviderFormat(): ToolProviderFormat {
    const live = inputSchemaFor(z.enum([...BUILT_IN_ENDPOINTS, ...this.externalNames()]))
    return {
      name: this.name,
      description: this.description,
      input_schema: zodToJsonSchema(live) as Record<string, unknown>
    }
  }
}

/**
 * Run a transfer the owner asked for, with the capabilities `tool` was built
 * with. Only the approval is skipped: the agent's allowed targets, the path
 * checks, read-only files and the skills registry hold as they do for the agent.
 */
export async function runOwnerFsTransfer(
  tool: FsTransferTool, input: unknown, workspace: AdfWorkspace, opts: { signal?: AbortSignal } = {},
): Promise<ToolResult> {
  const parsed = InputSchema.safeParse(input)
  if (!parsed.success) {
    const { path, message } = parsed.error.issues[0]
    return { content: `Invalid transfer: ${[path.join('.'), message].filter(Boolean).join(': ')}`, isError: true }
  }
  return tool.transfer(parsed.data, workspace, { owner: true, signal: opts.signal })
}

/** The targets to offer: with compute_exec disabled, a call that names an external one is always refused. */
function usableTargets(caps: ComputeCapabilities): string[] {
  const available = availableTargets(caps)
  return caps.computeExec?.enabled === false ? available.filter((name) => !externalTarget(name, caps)) : available
}

function fullPath(ep: string, path: string, caps: ComputeCapabilities): string {
  const target = externalTarget(ep, caps)
  return quotedShort(target ? posix.join(target.workdir, path) : path)
}

/** What the owner is asked. Everything the agent chose is quoted and comes after "Chosen by the agent". */
function describeTransfer({ from, to, sourcePath, destPath }: Transfer, caps: ComputeCapabilities, replaces: boolean, source = ''): string {
  const names = [from, to].map((ep) => registeredNote(ep, caps))
  return `Copy from ${machine(from, caps)} to ${machine(to, caps)}${replaces ? ' and replace a read-only file' : ''}. ${source && `${source} `}`
    + `Chosen by the agent: destination ${fullPath(to, destPath, caps)}, source ${fullPath(from, sourcePath, caps)}${names.join('')}.`
}

function describeSource(staged: Staged | undefined): string {
  if (!staged) return 'The source was not read yet: its size and contents are unknown.'
  const { folder, files, bytes, links } = staged
  const left = links > 0 ? ` ${links} ${links === 1 ? 'link or special file is' : 'links or special files are'} left out.` : ''
  return `The source is a ${folder ? `folder with ${files} ${files === 1 ? 'file' : 'files'}` : 'file'}, ${formatSize(bytes)}.${left}`
}

/** Owner actions on compute go to the runtime's log, as a container rebuild does. */
function logOwnerTransfer(transfer: Transfer, caps: ComputeCapabilities, result: ToolResult, ms: number): void {
  if (![transfer.from, transfer.to].some((ep) => ep === 'host' || externalTarget(ep, caps))) return
  const { from, to, sourcePath, destPath } = transfer
  console.log(`[Compute] ${result.isError ? 'Failed to copy' : 'Copied'} ${fullPath(from, sourcePath, caps)} from ${machine(from, caps)}`
    + ` to ${fullPath(to, destPath, caps)} on ${machine(to, caps)} on request, agent ${caps.agentId} (${ms} ms)`)
}

function replacesReadOnly({ to, destPath }: Transfer, workspace: AdfWorkspace): boolean {
  return to === 'vfs' && workspace.getFileProtection(destPath.replace(/\/$/, '')) === 'read_only'
}

function sameTarget(a: ExecutionTarget | undefined, b: ExecutionTarget | undefined): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

/** Errors reach agents, so they do not show paths of the runtime's computer. `places` lists the longest first. */
async function withoutLocalPaths(err: unknown, places: Array<[path: string, shown: string]>): Promise<string> {
  let message = err instanceof Error ? err.message : String(err)
  for (const [path, shown] of places) {
    if (path.length < 2) continue
    // The same folder may also be named by its real path, e.g. without a short 8.3 name.
    for (const dir of new Set([path, await realpath(path).catch(() => path)])) {
      for (const form of [dir.replaceAll('\\', '\\\\'), dir, dir.replaceAll('\\', '/')]) message = message.replaceAll(form, shown)
    }
  }
  return message
}

/** A staged copy: the digest is of its paths, modes and contents. */
async function inspect(root: string, signal?: AbortSignal): Promise<Omit<Staged, 'links'>> {
  let files = 0
  let bytes = 0
  const hash = createHash('sha256')
  const add = async (path: string, name: string): Promise<void> => {
    if (signal?.aborted) throw new Error('Interrupted. Nothing was written.')
    const info = await lstat(path)
    const directory = info.isDirectory()
    hash.update(JSON.stringify([name, info.mode, directory ? 'folder' : info.size]))
    if (directory) for (const entry of (await readdir(path)).sort()) await add(join(path, entry), `${name}/${entry}`)
    else {
      files++
      bytes += info.size
      for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer)
    }
  }
  await add(root, '')
  return { digest: hash.digest('hex'), folder: (await lstat(root)).isDirectory(), files, bytes }
}

function addLinks(links: CopyReport, more: CopyReport): void {
  links.skipped.push(...more.skipped)
  links.skippedCount += more.skippedCount
}

/** Copy out of the host workspace without its links; adds those it left out to `links`. */
async function pullHost(root: string, path: string, staging: string, links: CopyReport): Promise<void> {
  const source = await realContainedPath(root, path)
  const top = await lstat(source)
  if (!top.isFile() && !top.isDirectory()) throw new Error(`Cannot transfer "${path}": it is a link or a special file.`)
  await cp(source, staging, {
    recursive: true,
    filter: async (from) => {
      const entry = await lstat(from)
      if (entry.isFile() || entry.isDirectory()) return true
      addLinks(links, { skipped: [relative(source, from).replaceAll('\\', '/')], skippedCount: 1 })
      return false
    },
  })
}

/** Delete everything under `dir` that is not a regular file or a folder; adds what it removed to `links`. */
async function removeLinks(dir: string, rel: string, links: CopyReport): Promise<void> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = posix.join(rel, entry.name)
    if (entry.isDirectory()) await removeLinks(join(dir, entry.name), path, links)
    else if (!entry.isFile()) {
      await unlink(join(dir, entry.name))
      addLinks(links, { skipped: [path], skippedCount: 1 })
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
  // 'foo:bar' would become a hidden stream of foo, and 'C:x' would become x.
  if (process.platform === 'win32' && relativePath.includes(':')) {
    throw new Error(`"${relativePath}" is not a possible file name on Windows because of the ":".`)
  }
  const candidate = resolve(root, relativePath)
  const fromRoot = relative(root, candidate)
  if (fromRoot === '..' || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot)) {
    throw new Error('Transfer path escapes its folder.')
  }
  return candidate
}

/** A contained path whose existing part does not leave `root` through a link either. */
async function realContainedPath(root: string, relativePath: string): Promise<string> {
  const candidate = containedHostPath(root, relativePath)
  const realRoot = await realpath(root)
  for (let existing = candidate; ; existing = dirname(existing)) {
    const info = await lstat(existing).catch(() => null)
    if (!info) continue
    // A dangling link has no real path; writing to it would create its target.
    const real = await realpath(existing).catch(() => null)
    const inside = real === null ? null : relative(realRoot, real)
    if (inside === null || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
      throw new Error('Transfer path leaves the host workspace through a link.')
    }
    return candidate
  }
}
