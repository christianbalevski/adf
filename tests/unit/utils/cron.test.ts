import { describe, expect, it } from 'vitest'
import { MAX_CRON_LENGTH, parseCron } from '../../../src/main/utils/cron'
import { SetTimerTool } from '../../../src/main/tools/built-in/sys-set-timer.tool'
import type { AdfWorkspace } from '../../../src/main/adf/adf-workspace'

const long = `${Array(200).fill('0').join(',')} * * * *`

describe('parseCron', () => {
  it('refuses an expression over the limit and accepts full minute and hour lists', () => {
    expect(() => parseCron(long, 0)).toThrow(`the limit is ${MAX_CRON_LENGTH}`)
    const range = (n: number) => Array.from({ length: n }, (_, i) => i).join(',')
    const full = `${range(60)} ${range(24)} * * *`
    expect(full.length).toBeLessThanOrEqual(MAX_CRON_LENGTH)
    expect(parseCron(full, 0).next().getTime()).toBe(60_000)
  })

  it('sys_set_timer reports it and sets nothing', async () => {
    const added: unknown[] = []
    const ws = { getAgentConfig: () => ({ loops: [] }), getLoopName: () => 'main', addTimer: (...a: unknown[]) => { added.push(a); return 1 } } as unknown as AdfWorkspace
    const tool = new SetTimerTool()
    const bad = await tool.execute({ schedule: { type: 'cron', cron: long }, scope: ['agent'] }, ws)
    expect(bad).toMatchObject({ isError: true, content: expect.stringContaining('Invalid cron expression') })
    expect(added).toEqual([])
    expect((await tool.execute({ schedule: { type: 'cron', cron: '0 9 * * 1-5' }, scope: ['agent'] }, ws)).isError).toBe(false)
  })
})
