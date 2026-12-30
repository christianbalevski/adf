/** What a model can run on: the engine's own device list, plus RAM and CPU. */
import type { LocalDeviceMode, LocalGpu, LocalHardware } from '../../shared/types/local-models.types'
import { ramReserve } from '../../shared/local-models/fit'
import type { RunCommand } from './engine-install'

const MIB = 1024 * 1024
const GIB = 1024 * MIB

export interface SystemInfo {
  platform: string
  arch: string
  cpu: string
  cores: number
  ramBytes: number
}

/**
 * Lines of `llama-server --list-devices`:
 *   Available devices:
 *     MTL0: Apple M3 Max (49152 MiB, 49152 MiB free)
 *     BLAS: Accelerate (0 MiB, 0 MiB free)
 * or `  (none)`. A backend can print log lines before them.
 */
export function parseDevices(output: string): LocalGpu[] {
  const gpus: LocalGpu[] = []
  for (const line of output.split(/\r?\n/)) {
    const m = /^\s+([A-Za-z]+\d*): (.+) \((\d+) MiB, (\d+) MiB free\)\s*$/.exec(line)
    if (!m) continue
    const [, device, name, total, free] = m
    // Without memory of its own it holds no model: macOS lists its Accelerate library as a device.
    if (Number(total) === 0) continue
    gpus.push({
      device, name,
      totalBytes: Number(total) * MIB,
      freeBytes: Number(free) * MIB,
      integrated: !device.startsWith('MTL') && (isSoftwareDevice(name) || isIntegratedGpu(name)),
    })
  }
  return gpus
}

/** Vulkan drivers that run on the CPU. */
export function isSoftwareDevice(name: string): boolean {
  return /llvmpipe|lavapipe|swiftshader|softpipe|basic render/i.test(name)
}

/** GPUs that use system memory: a model runs there no faster than on the CPU, and often slower. */
export function isIntegratedGpu(name: string): boolean {
  if (/intel/i.test(name)) return !/arc\b.*\b[ab]\d{2,3}m?\b/i.test(name)
  // `AMD Radeon(TM) Graphics`, `AMD Radeon 780M Graphics`, `AMD Radeon Vega 8 Graphics`; `Radeon RX 6800M` is a card.
  if (/radeon|amd/i.test(name)) return /radeon(\s*\(tm\))?\s+graphics/i.test(name) || /\b\d{3}m\b/i.test(name) || /vega \d{1,2}\b(?!.*rx)/i.test(name) && !/\brx\b/i.test(name)
  return /adreno|mali|microsoft direct3d12/i.test(name)
}

/** The devices a model may use. An empty list: the CPU. */
export function selectDevices(gpus: LocalGpu[], mode: LocalDeviceMode): LocalGpu[] {
  if (mode === 'cpu') return []
  const own = gpus.filter((gpu) => !gpu.integrated)
  if (own.length > 0 || mode === 'auto') return own
  return gpus.filter((gpu) => !isSoftwareDevice(gpu.name)).slice(0, 1)
}

export function isAppleSilicon(system: Pick<SystemInfo, 'platform' | 'arch'>): boolean {
  return system.platform === 'darwin' && system.arch === 'arm64'
}

/**
 * The preset's `device` value; undefined leaves the choice to the engine.
 * `none` keeps the CPU build from offloading to an integrated GPU. `gpus` is
 * undefined when the engine could not list them: Apple silicon always has one,
 * so the engine chooses there. Elsewhere the CPU is safe: a driver that fails
 * here fails a model too.
 */
export function deviceOption(system: Pick<SystemInfo, 'platform' | 'arch'>, gpus: LocalGpu[] = [], mode: LocalDeviceMode): string | undefined {
  if (gpus.length === 0 && mode !== 'cpu' && isAppleSilicon(system)) return undefined
  const used = selectDevices(gpus, mode)
  if (used.length === 0) return 'none'
  return used.length === gpus.length ? undefined : used.map((gpu) => gpu.device).join(',')
}

/** `gpus`: the engine's device list; undefined before the engine is installed, or when it could not be read. */
export function describeHardware(system: SystemInfo, gpus: LocalGpu[] | undefined, mode: LocalDeviceMode, limitGb = 0): LocalHardware {
  const apple = isAppleSilicon(system)
  const used = selectDevices(gpus ?? [], mode)
  // What the system and other programs keep.
  const cpuBytes = Math.max(system.ramBytes - Math.max(4 * GIB, system.ramBytes / 4), system.ramBytes / 4)
  // An estimate of Metal's working set limit. Metal's own number replaces it once the engine is installed.
  const appleBytes = system.ramBytes * (system.ramBytes <= 36 * GIB ? 2 / 3 : 3 / 4)
  const estimated = apple && gpus === undefined && mode !== 'cpu'
  const deviceBytes = Math.floor(estimated ? appleBytes : used.length > 0 ? used.reduce((sum, gpu) => sum + gpu.totalBytes, 0) : cpuBytes)
  // A graphics card has the RAM beside it; the others share one memory.
  const isCard = !apple && used.some((gpu) => !gpu.integrated)
  const maxBytes = deviceBytes + (isCard ? ramReserve(system.ramBytes) : 0)
  const limitBytes = limitGb > 0 ? Math.min(limitGb * GIB, maxBytes) : undefined
  return {
    platform: system.platform,
    arch: system.arch,
    cpu: system.cpu,
    cores: system.cores,
    ramBytes: system.ramBytes,
    unifiedMemory: apple,
    gpus: gpus ?? [],
    backend: estimated ? 'metal' : used.length === 0 ? 'cpu' : used[0].device.startsWith('MTL') ? 'metal' : 'vulkan',
    usableBytes: Math.min(deviceBytes, limitBytes ?? Infinity),
    ...(limitBytes !== undefined && { limitBytes }),
    maxBytes,
  }
}

/** Asks the installed engine for its devices; undefined when it gave no list. */
export async function listDevices(exe: string, run: RunCommand): Promise<LocalGpu[] | undefined> {
  const { code, stdout } = await run(exe, ['--list-devices'], { timeoutMs: 60_000 })
  return code === 0 ? parseDevices(stdout) : undefined
}
