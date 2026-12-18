import { describe, it, afterAll } from 'vitest'
import { performance } from 'perf_hooks'
import { join } from 'path'
import { tmpdir } from 'os'
import { unlinkSync, existsSync, writeFileSync } from 'fs'
import { AdfWorkspace } from '../../src/main/adf/adf-workspace'
import { ToolRegistry } from '../../src/main/tools/tool-registry'
import { FsReadTool } from '../../src/main/tools/built-in/fs-read.tool'
import { shellReadFile } from '../../src/main/tools/shell/commands/fs-read-helper'

/**
 * Storage benchmarks (opt-in: RUN_BENCH=1), through public APIs only, so the
 * same file runs against any revision. Each op reports the median of its
 * runs; BENCH_OUT=<file> writes them as JSON.
 *
 * The workspace holds 135 MB of binary files beside a few thousand small
 * ones, the size at which listing files and renaming a folder used to scan
 * every BLOB's overflow pages.
 */

const RUN = process.env.RUN_BENCH === '1'
const testFile = join(tmpdir(), `adf-storage-bench-${Date.now()}.adf`)
const results: Record<string, number> = {}

async function median(name: string, runs: number, fn: () => unknown): Promise<void> {
  await fn()
  const samples: number[] = []
  for (let i = 0; i < runs; i++) {
    const start = performance.now()
    await fn()
    samples.push(performance.now() - start)
  }
  samples.sort((a, b) => a - b)
  results[name] = Number(samples[samples.length >> 1].toFixed(3))
  console.log(`[bench] ${name}: ${results[name]} ms median (${runs} runs)`)
}

describe.skipIf(!RUN)('storage bench', () => {
  let ws: AdfWorkspace
  const registry = new ToolRegistry()
  registry.register(new FsReadTool())

  afterAll(() => {
    try { ws?.close() } catch { /* ignore */ }
    for (const suffix of ['', '-shm', '-wal']) {
      if (existsSync(testFile + suffix)) try { unlinkSync(testFile + suffix) } catch { /* ignore */ }
    }
    if (process.env.BENCH_OUT) writeFileSync(process.env.BENCH_OUT, JSON.stringify(results, null, 2))
  })

  it('seeds', () => {
    ws = AdfWorkspace.create(testFile, { name: 'agent-1' })
    const line = 'const foo = bar(baz, "qux"); // some code here\n'
    ws.writeFile('src/big.ts', line.repeat(Math.ceil(10e6 / line.length)))
    for (let i = 0; i < 300; i++) ws.writeFileBuffer(`blobs/f${i}.bin`, Buffer.alloc(450 * 1024, i % 251))
    for (let i = 0; i < 2000; i++) ws.writeFile(`misc/m${i}.txt`, `m ${i}`)
    for (let i = 0; i < 200; i++) ws.writeFile(`docs/notes/n${i}.md`, `note ${i}`)
  }, 600_000)

  // cat / grep / sed on a 10 MB file: fs_read through the registry.
  it('shell read of a 10 MB file', async () => {
    await median('shell_read_10mb', 9, () => shellReadFile(registry, ws, 'src/big.ts'))
  }, 120_000)

  // Shell globs, grep -r and the Files panel list repeatedly between writes.
  it('list files', async () => {
    await median('list_files', 9, () => ws.listFiles())
  }, 120_000)

  it('rename a 200-file folder', async () => {
    let flip = false
    await median('rename_folder_200', 9, () => {
      flip = !flip
      return flip ? ws.renameFolder('docs/notes', 'docs/moved') : ws.renameFolder('docs/moved', 'docs/notes')
    })
  }, 120_000)
})
