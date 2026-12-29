/**
 * The llama.cpp build ADF is tested with, and the release asset each platform
 * runs. Update PINNED_ENGINE_VERSION and the table together, from the release's
 * asset list (GitHub reports each asset's sha256).
 */

export const PINNED_ENGINE_VERSION = 'b13663'

const RELEASES = 'https://github.com/ggml-org/llama.cpp/releases/download'

export interface EngineAsset {
  version: string
  name: string
  url: string
  sizeBytes: number
  sha256: string
}

/**
 * macOS: Metal. Windows and Linux: Vulkan, which also carries the CPU backends
 * and runs on them when no Vulkan device is found.
 */
const ASSET_SUFFIX: Record<string, string> = {
  'darwin-arm64': 'macos-arm64.tar.gz',
  'win32-x64': 'win-vulkan-x64.zip',
  'win32-arm64': 'win-vulkan-arm64.zip',
  'linux-x64': 'ubuntu-vulkan-x64.tar.gz',
  'linux-arm64': 'ubuntu-vulkan-arm64.tar.gz',
}

const PINNED: Record<string, { sizeBytes: number; sha256: string }> = {
  'darwin-arm64': { sizeBytes: 17904851, sha256: '4f418b2dce0ccad11c704b6d2bc1f6a14887b9000f114e475237f9630325c003' },
  'win32-x64': { sizeBytes: 31157562, sha256: 'afd0e8cde93050349439576f47a8c0ef62159d034494305f68e3003de25671b0' },
  'win32-arm64': { sizeBytes: 20311085, sha256: '8c85d253338e4e3f01cc1984a3ab37f294fdec333cbda55c373f9a987d7b5527' },
  'linux-x64': { sizeBytes: 29495066, sha256: '2546fdfb1a887f0152cb9281eb57796d7b3ea1bf9acc2ddb7420da1a78906c7a' },
  'linux-arm64': { sizeBytes: 24923265, sha256: 'c230ea444f321514ba92136e6de8f81e7a38d4a0b6c459f0ecaa436d47d384e5' },
}

/** The asset's file name in release `version`; null where llama.cpp has no build ADF runs. */
export function engineAssetName(version: string, platform: string, arch: string): string | null {
  const suffix = ASSET_SUFFIX[`${platform}-${arch}`]
  return suffix ? `llama-${version}-bin-${suffix}` : null
}

export function engineAssetUrl(version: string, name: string): string {
  return `${RELEASES}/${version}/${name}`
}

/** The tested build for a platform; null = unsupported. */
export function pinnedEngineAsset(platform: string, arch: string): EngineAsset | null {
  const name = engineAssetName(PINNED_ENGINE_VERSION, platform, arch)
  const pinned = PINNED[`${platform}-${arch}`]
  if (!name || !pinned) return null
  return { version: PINNED_ENGINE_VERSION, name, url: engineAssetUrl(PINNED_ENGINE_VERSION, name), ...pinned }
}

/** `b13663` → 13663; NaN for anything else. */
export function engineBuild(version: string): number {
  return /^b\d+$/.test(version) ? Number(version.slice(1)) : NaN
}
