import { describe, expect, it } from 'vitest'
import { engineBuild, PINNED_ENGINE_VERSION, pinnedEngineAsset } from '../../../src/main/local-models/engine-manifest'
import { describeHardware, deviceOption, isIntegratedGpu, listDevices, parseDevices, type SystemInfo } from '../../../src/main/local-models/hardware'

const GIB = 1024 ** 3
const METAL = `Available devices:
  MTL0: Apple M3 Max (49152 MiB, 49152 MiB free)
  BLAS: Accelerate (0 MiB, 0 MiB free)
`
const INTEL = `ggml_vulkan: Found 1 Vulkan devices:
Available devices:
  Vulkan0: Intel(R) RaptorLake-S Mobile Graphics Controller (16250 MiB, 15482 MiB free)
`
const TWO = `Available devices:
  Vulkan0: NVIDIA GeForce RTX 4070 (12282 MiB, 11500 MiB free)
  Vulkan1: AMD Radeon(TM) Graphics (15900 MiB, 15000 MiB free)
`
const mac = (ram: number): SystemInfo => ({ platform: 'darwin', arch: 'arm64', cpu: 'Apple M3 Max', cores: 16, ramBytes: ram * GIB })
const pc: SystemInfo = { platform: 'win32', arch: 'x64', cpu: 'CPU', cores: 8, ramBytes: 32 * GIB }

describe('engine manifest', () => {
  it('has a checksummed asset for every platform ADF runs on', () => {
    for (const [platform, arch, end] of [
      ['darwin', 'arm64', 'macos-arm64.tar.gz'], ['win32', 'x64', 'win-vulkan-x64.zip'], ['win32', 'arm64', 'win-vulkan-arm64.zip'],
      ['linux', 'x64', 'ubuntu-vulkan-x64.tar.gz'], ['linux', 'arm64', 'ubuntu-vulkan-arm64.tar.gz'],
    ]) {
      const asset = pinnedEngineAsset(platform, arch)!
      expect(asset.url).toBe(`https://github.com/ggml-org/llama.cpp/releases/download/${PINNED_ENGINE_VERSION}/llama-${PINNED_ENGINE_VERSION}-bin-${end}`)
      expect(asset.sha256).toMatch(/^[0-9a-f]{64}$/)
      expect(asset.sizeBytes).toBeGreaterThan(1e6)
    }
    expect(pinnedEngineAsset('darwin', 'x64')).toBeNull()
    expect(engineBuild('b13663')).toBe(13663)
    expect(engineBuild('../b1')).toBeNaN()
  })
})

describe('hardware', () => {
  it('reads the device list of each backend', () => {
    expect(parseDevices(METAL)).toEqual([{ device: 'MTL0', name: 'Apple M3 Max', totalBytes: 48 * GIB, freeBytes: 48 * GIB, integrated: false }])
    expect(parseDevices(INTEL)).toMatchObject([{ device: 'Vulkan0', integrated: true }])
    expect(parseDevices('Available devices:\n  (none)\n')).toEqual([])
  })

  it('uses the size Metal reports, and an estimate from RAM before the install', () => {
    expect(describeHardware(mac(64), parseDevices(METAL), 'auto')).toMatchObject({ backend: 'metal', unifiedMemory: true, usableBytes: 48 * GIB })
    expect(describeHardware(mac(36), undefined, 'auto')).toMatchObject({ backend: 'metal', usableBytes: 24 * GIB })
    expect(describeHardware(mac(64), undefined, 'auto').usableBytes).toBe(48 * GIB)
    expect(describeHardware(mac(64), parseDevices(METAL), 'cpu').backend).toBe('cpu')
  })

  it('never puts Apple silicon on the CPU for a list that is missing or empty', async () => {
    for (const gpus of [undefined, []]) {
      expect(deviceOption(mac(64), gpus, 'auto')).toBeUndefined()
      expect(deviceOption(mac(64), gpus, 'cpu')).toBe('none')
      expect(deviceOption(pc, gpus, 'auto')).toBe('none')
    }
    const listed = (code: number | null) => listDevices('llama-server', async () => ({ code, stdout: 'Available devices:\n  (none)\n', stderr: '' }))
    expect(await listed(0)).toEqual([])
    expect(await listed(1)).toBeUndefined()
    expect(await listed(null)).toBeUndefined()
  })

  it('leaves integrated GPUs out in automatic mode', () => {
    expect(deviceOption(mac(64), parseDevices(METAL), 'auto')).toBeUndefined()
    expect(deviceOption(pc, parseDevices(INTEL), 'auto')).toBe('none')
    expect(deviceOption(pc, parseDevices(INTEL), 'gpu')).toBeUndefined()
    // It has no memory beside the RAM.
    expect(describeHardware(pc, parseDevices(INTEL), 'gpu').maxBytes).toBe(16250 * 1024 ** 2)
    expect(deviceOption(pc, parseDevices(TWO), 'auto')).toBe('Vulkan0')
    expect(deviceOption(pc, parseDevices(TWO), 'cpu')).toBe('none')
    expect(describeHardware(pc, parseDevices(INTEL), 'auto')).toMatchObject({ backend: 'cpu', usableBytes: 24 * GIB })
    expect(describeHardware(pc, parseDevices(TWO), 'auto')).toMatchObject({ backend: 'vulkan', usableBytes: 12282 * 1024 * 1024 })
  })

  it.each([
    ['Intel(R) UHD Graphics 770', true], ['Intel(R) Iris(R) Xe Graphics', true], ['Intel(R) Arc(TM) A770 Graphics', false],
    ['AMD Radeon 780M Graphics', true], ['AMD Radeon RX 7900 XTX', false], ['AMD Radeon RX 6800M', false], ['NVIDIA GeForce RTX 4090', false],
  ])('%s: integrated %s', (name, integrated) => {
    expect(isIntegratedGpu(name)).toBe(integrated)
  })
})
