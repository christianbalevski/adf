import { existsSync, statSync } from 'node:fs'
import { BaseSequencer, type TestSpecification } from 'vitest/node'

/**
 * How long a file is likely to run, judged by its size. A file like
 * foo.part.test.ts runs a part of foo.cases.ts: those are the slowest suites,
 * split so their parts run side by side, and they start first.
 */
function weight({ moduleId }: TestSpecification): number {
  const cases = moduleId.replace(/\.[^./\\]+\.test\.tsx?$/, '.cases.ts')
  return cases !== moduleId && existsSync(cases) ? Number.MAX_SAFE_INTEGER : statSync(moduleId).size
}

const heaviestFirst = (files: TestSpecification[]) =>
  files.map((file) => ({ file, weight: weight(file) }))
    .sort((a, b) => b.weight - a.weight || (a.file.moduleId < b.file.moduleId ? -1 : 1))
    .map(({ file }) => file)

/** Starts slow files first, so none is left running alone, and deals them evenly to the shards. */
export class HeaviestFirstSequencer extends BaseSequencer {
  async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    return heaviestFirst(files)
  }

  async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const { index, count } = this.ctx.config.shard!
    // Back and forth (1 2 3 3 2 1 ...), so no shard gets the heaviest of every round.
    return heaviestFirst(files).filter((_, i) => {
      const turn = i % (2 * count)
      return (turn < count ? turn : 2 * count - 1 - turn) === index - 1
    })
  }
}
