import { describe, expect, it } from 'vitest'
import { parseCron } from '../../../src/main/utils/cron'
import { SetTimerTool } from '../../../src/main/tools/built-in/sys-set-timer.tool'
import type { AdfWorkspace } from '../../../src/main/adf/adf-workspace'

/** Every value of three fields, spelled out: valid, and long. */
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i).join(',')
const long = `${range(0, 59)} ${range(0, 23)} ${range(1, 31)} * *`
const tooLong = `${Array(600).fill('0').join(',')} * * * *`

describe('parseCron', () => {
  it('accepts every expression the parser does, however long, and refuses one over its limit', () => {
    expect(long.length).toBeGreaterThan(256)
    expect(parseCron(long, 0).next().getTime()).toBe(60_000)
    expect(() => parseCron(tooLong, 0)).toThrow(/too long/)
  })

  it('sys_set_timer reports a refusal and sets nothing', async () => {
    const added: unknown[] = []
    const ws = { getAgentConfig: () => ({ loops: [] }), getLoopName: () => 'main', addTimer: (...a: unknown[]) => { added.push(a); return 1 } } as unknown as AdfWorkspace
    const tool = new SetTimerTool()
    const bad = await tool.execute({ schedule: { type: 'cron', cron: tooLong }, scope: ['agent'] }, ws)
    expect(bad).toMatchObject({ isError: true, content: expect.stringContaining('Invalid cron expression') })
    expect(added).toEqual([])
    expect((await tool.execute({ schedule: { type: 'cron', cron: long }, scope: ['agent'] }, ws)).isError).toBe(false)
  })
})
