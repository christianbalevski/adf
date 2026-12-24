import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { leaseDir } from '../runtime/agent-lease'
import { removeWithDisk } from './firecracker'

export const spareLabel = 'io.adf.spare'
export const sparePrefix = 'adf.spare.'
export interface AgentOwner { kind: 'agent'; agentId: string; agentName: string }
export interface Spare {
  name: string
  recipe: string
  ready: Promise<void>
}

type Run = (args: string[]) => Promise<{ code: number; stdout: string; stderr: string; timedOut?: boolean }>

/** Podman labels are immutable. Stamp spares with a random ID and bind
 * that ID to an owner in the machine-local lease directory before rename.
 * No guest-controlled files or agent-provided paths participate. */
function record(token: string): string {
  if (!/^adf\.spare\.[a-f0-9-]{36}$/.test(token)) throw new Error('Invalid compute spare ID')
  return join(leaseDir(), 'compute', token + '.json')
}

export async function spareOwner(token: string, name: string): Promise<AgentOwner | null> {
  try {
    const data = JSON.parse(await readFile(record(token), 'utf8'))
    if (data.name === name && typeof data.agentId === 'string' && typeof data.agentName === 'string') {
      return { kind: 'agent', agentId: data.agentId, agentName: data.agentName }
    }
  } catch { /* unknown ownership must not be guessed */ }
  return null
}

export async function removeSpareRecord(token: string): Promise<void> {
  try { await rm(record(token), { force: true }) } catch { /* stale metadata never grants ownership */ }
}

/** A FIFO of pristine, single-use environments. Never discover a spare by
 * scanning Podman: after a restart we cannot prove it has never been used. */
export class ComputePool {
  private readonly slots: Spare[] = []
  readonly limit: number
  constructor(warm = Number(process.env.ADF_COMPUTE_WARM)) {
    this.limit = Number.isInteger(warm) && warm >= 1 && warm <= 8 ? warm : 0
  }
  get size(): number { return this.slots.length }

  fill(recipe: string, create: (name: string) => Promise<void>): Promise<void> {
    const name = sparePrefix + randomUUID()
    const spare = { name, recipe, ready: create(name) }
    this.slots.push(spare)
    // Failed preparations stay reserved until cleanup is confirmed. They
    // cannot be assigned: claim checks readiness first.
    return spare.ready
  }

  take(): Spare | undefined {
    return this.slots.shift()
  }

  async assign(run: Run, spare: Spare, name: string, owner: AgentOwner): Promise<void> {
    const path = record(spare.name)
    await mkdir(join(leaseDir(), 'compute'), { recursive: true, mode: 0o700 })
    await writeFile(path, JSON.stringify({ ...owner, name }), { flag: 'wx', mode: 0o600 })
    // Atomic with respect to another runtime creating the same destination.
    // On timeout never delete by ID or by destination: rename may have won.
    const renamed = await run(['rename', spare.name, name])
    if (renamed.code) throw new Error(renamed.stderr || 'Could not claim warm compute. Retry the request.')
  }

  async discard(run: Run, spare: Spare): Promise<void> {
    await spare.ready.catch(() => {})
    try {
      const removed = await removeWithDisk(run, spare.name)
      if (!removed.code) {
        await removeSpareRecord(spare.name)
        return
      }
      // Rename may have succeeded despite a timeout. Only the original
      // random name is disposable. Leave the owner's binding in that case.
      const exists = await run(['container', 'exists', spare.name])
      if (exists.code === 1 && !exists.stderr && !exists.timedOut) return
      throw new Error('Could not remove a compute spare. Check Podman and retry.')
    } catch (error) {
      // Keep this reservation and retry cleanup on next use. An uncertain
      // spare is never eligible for assignment.
      this.slots.unshift({ ...spare, recipe: '' })
      throw error
    }
  }
}
