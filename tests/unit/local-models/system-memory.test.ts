import { describe, expect, it } from 'vitest'
import { describeHardware } from '../../../src/main/local-models/hardware'
import { parseModelProcesses, parseVmStat, readSystemMemory } from '../../../src/main/local-models/system-memory'
import { automaticContext, estimateFit } from '../../../src/shared/local-models/fit'
import { modelMemory } from '../../../src/shared/local-models/memory'
import { waitingText } from '../../../src/shared/local-models/waiting'
import { localModel, localState } from './cli-fixture'

const GIB = 1024 ** 3
const VM_STAT = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                               10000.
Pages active:                            900000.
Pages inactive:                          800000.
Pages wired down:                        200000.
Pages purgeable:                          50000.
"Translation faults":                 123456789.
File-backed pages:                       700000.
Anonymous pages:                        1000000.
Pages stored in compressor:              300000.
Pages occupied by compressor:            100000.
`

describe('system memory', () => {
  it('is what Activity Monitor shows as used, without cached files', async () => {
    expect(parseVmStat(VM_STAT)).toBe((1_000_000 - 50_000 + 200_000 + 100_000) * 16384)
    expect(parseVmStat('')).toBeUndefined()
    const run = (level: string) => async (file: string) => ({ code: 0, stderr: '', stdout: file.endsWith('vm_stat') ? VM_STAT : level })
    expect(await readSystemMemory(run('1\n'), 'darwin', 64 * GIB)).toMatchObject({ totalBytes: 64 * GIB, high: false })
    expect(await readSystemMemory(run('2\n'), 'darwin', 64 * GIB)).toMatchObject({ high: true })
    expect(await readSystemMemory(async () => ({ code: 1, stdout: '', stderr: '' }), 'darwin', GIB)).toBeUndefined()
    expect(await readSystemMemory(run(''), 'linux', 100, () => 4)).toEqual({ usedBytes: 96, totalBytes: 100, high: true })
  })

  it('of the engine is read by model', () => {
    const exe = '/Users/me/Library/Application Support/adf/engine/b1/llama-server'
    expect(parseModelProcesses([
      `  2048 ${exe} --host 127.0.0.1 --models-max 1`,
      ` 4096 ${exe} --port 5 --alias org-1/A-GGUF:Q8_0 --cache-ram 256`,
      ` 8192 ${exe} --port 6 --alias folder/my model --cache-ram 256`,
      ' 9999 /usr/bin/other --alias x --y',
    ].join('\n'), exe)).toEqual(new Map([['org-1/A-GGUF:Q8_0', 4096 * 1024], ['folder/my model', 8192 * 1024]]))
  })
})

describe('a limit', () => {
  const mac = { platform: 'darwin', arch: 'arm64', cpu: 'Apple M4 Max', cores: 16, ramBytes: 128 * GIB }
  const pc = { platform: 'win32', arch: 'x64', cpu: 'cpu', cores: 8, ramBytes: 64 * GIB }
  const card = [{ device: 'Vulkan0', name: 'NVIDIA', totalBytes: 12 * GIB, freeBytes: 12 * GIB, integrated: false }]
  const model = (hardware: ReturnType<typeof describeHardware>, sizeGb: number, parallel = 1) =>
    ({ facts: { contextLength: 131_072, kvWidth: 60_000 }, sizeBytes: sizeGb * GIB, kvCache: 'f16' as const, parallel, hardware })

  it('only lowers what the machine has', () => {
    expect(describeHardware(mac, undefined, 'auto')).toMatchObject({ usableBytes: 96 * GIB, maxBytes: 96 * GIB })
    expect(describeHardware(mac, undefined, 'auto', 64)).toMatchObject({ usableBytes: 64 * GIB, limitBytes: 64 * GIB, maxBytes: 96 * GIB })
    expect(describeHardware(mac, undefined, 'auto', 200)).toMatchObject({ usableBytes: 96 * GIB, limitBytes: 96 * GIB })
    expect(describeHardware(pc, card, 'auto', 30)).toMatchObject({ usableBytes: 12 * GIB, limitBytes: 30 * GIB, maxBytes: 60 * GIB })
  })

  it('counts the prompt cache and every parallel request, and sets the fit and the context', () => {
    const free = describeHardware(mac, undefined, 'auto')
    const limited = describeHardware(mac, undefined, 'auto', 64)
    const at = (hardware: typeof free, sizeGb: number, parallel?: number) => estimateFit({ ...model(hardware, sizeGb, parallel), context: 32_768 })
    expect(at(limited, 40).bytes - at(free, 40).bytes).toBe(4 * GIB)
    expect([at(free, 60).verdict, at(limited, 60).verdict]).toEqual(['fits', 'too-large'])
    expect([at(limited, 45).verdict, at(limited, 45, 4).verdict]).toEqual(['fits', 'too-large'])
    expect([automaticContext(model(free, 53)), automaticContext(model(limited, 53))]).toEqual([65_536, 32_768])
    expect(estimateFit({ ...model(limited, 40), cacheRamMib: 0, context: 32_768 }).bytes).toBe(at(free, 40).bytes)
  })

  it('covers the RAM beside a graphics card too', () => {
    const at = (gb: number, sizeGb: number) => estimateFit({ ...model(describeHardware(pc, card, 'auto', gb), sizeGb), context: 8192 }).verdict
    expect([at(0, 5), at(0, 30), at(20, 5), at(20, 30)]).toEqual(['fits', 'slow', 'fits', 'too-large'])
  })
})

describe('the memory of the models', () => {
  const hardware = { ...localState().hardware, usableBytes: 10 * GIB, limitBytes: 10 * GIB }
  it('is short above the limit or when the machine is, and only while a model is loaded', () => {
    const memory = { usedBytes: GIB, totalBytes: 36 * GIB, high: false }
    const loaded = (gb: number) => [localModel({ status: 'loaded', memoryBytes: gb * GIB }), localModel({ status: 'unloaded' })]
    expect(modelMemory(localState({ hardware, memory, models: loaded(9) }))).toMatchObject({ usedBytes: 9 * GIB, mostBytes: 10 * GIB, short: false })
    expect(modelMemory(localState({ hardware, memory, models: loaded(11) })).short).toBe(true)
    expect(modelMemory(localState({ memory: { ...memory, high: true }, models: loaded(1) })).short).toBe(true)
    expect(modelMemory(localState({ memory: { ...memory, high: true }, models: [localModel()] })).short).toBe(false)
  })

  it('is what a turn says it waits for', () => {
    const model = localModel({ waitsForMemory: true })
    expect(waitingText(localState({ models: [model] }), model.id)).toBe('Waiting for memory…')
  })
})
