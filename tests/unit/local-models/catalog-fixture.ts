import type { LocalHardware } from '../../../src/shared/types/local-models.types'

export const GIB = 1024 ** 3

export function hardware(usableGib: number, extra: Partial<LocalHardware> = {}): LocalHardware {
  return {
    platform: 'darwin', arch: 'arm64', cpu: 'Test CPU', cores: 8, ramBytes: usableGib * GIB * 1.5,
    unifiedMemory: true, gpus: [], backend: 'metal', usableBytes: usableGib * GIB, maxBytes: usableGib * GIB, ...extra,
  } as LocalHardware
}

type Value = { type: number; write: (out: Writer) => void }

class Writer {
  private parts: Buffer[] = []
  u32(value: number): void { const b = Buffer.alloc(4); b.writeUInt32LE(value); this.parts.push(b) }
  u64(value: number | bigint): void { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(value)); this.parts.push(b) }
  text(value: string): void { const b = Buffer.from(value); this.u64(b.length); this.parts.push(b) }
  done(): Uint8Array { return new Uint8Array(Buffer.concat(this.parts)) }
}

export const u32 = (value: number): Value => ({ type: 4, write: (out) => out.u32(value) })
export const text = (value: string): Value => ({ type: 8, write: (out) => out.text(value) })
export const u32s = (values: number[]): Value => ({
  type: 9, write: (out) => { out.u32(4); out.u64(values.length); values.forEach((value) => out.u32(value)) },
})
export const texts = (values: string[]): Value => ({
  type: 9, write: (out) => { out.u32(8); out.u64(values.length); values.forEach((value) => out.text(value)) },
})
/** An array that says it has `length` elements and holds none. */
export const claimedArray = (element: number, length: number | bigint): Value => ({
  type: 9, write: (out) => { out.u32(element); out.u64(length) },
})

export interface GgufOptions {
  version?: number
  magic?: number
  keyCount?: number
  tensorCount?: number
  tensors?: { name: string; dimensions: number[]; type: number }[]
}

export function gguf(keys: Record<string, Value>, options: GgufOptions = {}): Uint8Array {
  const tensors = options.tensors ?? []
  const out = new Writer()
  out.u32(options.magic ?? 0x46554747)
  out.u32(options.version ?? 3)
  out.u64(options.tensorCount ?? tensors.length)
  out.u64(options.keyCount ?? Object.keys(keys).length)
  for (const [key, value] of Object.entries(keys)) {
    out.text(key)
    out.u32(value.type)
    value.write(out)
  }
  for (const tensor of tensors) {
    out.text(tensor.name)
    out.u32(tensor.dimensions.length)
    tensor.dimensions.forEach((size) => out.u64(size))
    out.u32(tensor.type)
    out.u64(0)
  }
  return out.done()
}

export const LLAMA_KEYS = {
  'general.architecture': text('llama'),
  'llama.block_count': u32(32),
  'llama.context_length': u32(131072),
  'llama.embedding_length': u32(4096),
  'llama.attention.head_count': u32(32),
  'llama.attention.head_count_kv': u32(8),
}
