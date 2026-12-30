/** The memory of the machine and of the engine's processes, as the system reports them. */
import { freemem } from 'node:os'
import type { SystemMemory } from '../../shared/types/local-models.types'
import type { RunCommand } from './engine-install'

/** Elsewhere than on macOS: less than this share available is short of memory. */
const LOW_SHARE = 0.05
const TIMEOUT_MS = 3000

/** Activity Monitor's "Memory Used": app memory, wired and compressed. The files macOS keeps in spare memory are not in it. */
export function parseVmStat(output: string): number | undefined {
  const page = Number(/page size of (\d+) bytes/.exec(output)?.[1])
  const pages = (name: string): number => Number(new RegExp(`^"?${name}"?:\\s+(\\d+)`, 'm').exec(output)?.[1])
  const used = (pages('Anonymous pages') - pages('Pages purgeable') + pages('Pages wired down') + pages('Pages occupied by compressor')) * page
  return Number.isFinite(used) && used > 0 ? used : undefined
}

export async function readSystemMemory(run: RunCommand, platform: string, totalBytes: number, free: () => number = freemem): Promise<SystemMemory | undefined> {
  if (platform !== 'darwin') {
    const available = free()
    return { usedBytes: Math.max(0, totalBytes - available), totalBytes, high: available < totalBytes * LOW_SHARE }
  }
  const [stat, level] = await Promise.all([
    run('/usr/bin/vm_stat', [], { timeoutMs: TIMEOUT_MS }),
    // The colour of Activity Monitor's memory pressure: 1 green, 2 yellow, 4 red.
    run('/usr/sbin/sysctl', ['-n', 'kern.memorystatus_vm_pressure_level'], { timeoutMs: TIMEOUT_MS }),
  ])
  const usedBytes = parseVmStat(stat.stdout)
  return usedBytes === undefined ? undefined : { usedBytes, totalBytes, high: Number(level.stdout.trim()) >= 2 }
}

/** Resident bytes of the engine's model processes, by model id, out of `ps -axo rss=,args=`. */
export function parseModelProcesses(output: string, exe: string): Map<string, number> {
  const found = new Map<string, number>()
  for (const line of output.split('\n')) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line)
    if (!m || !m[2].startsWith(exe)) continue
    const id = / --alias (.+?)(?= --|$)/.exec(m[2])?.[1].trim()
    if (id) found.set(id, Number(m[1]) * 1024)
  }
  return found
}

/** Windows has no quick way to tell the processes apart: the estimate stays there. */
export async function readModelProcesses(run: RunCommand, platform: string, exe: string): Promise<Map<string, number>> {
  if (platform === 'win32') return new Map()
  const { stdout } = await run('/bin/ps', ['-axww', '-o', 'rss=,args='], { timeoutMs: TIMEOUT_MS })
  return parseModelProcesses(stdout, exe)
}
