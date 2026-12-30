import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { STEP_MOVES, playNext, type PlayedMove } from '../../../src/renderer/components/agent/step-moves'

it.each(['thinking', 'compacting'] as const)('plays a varied series while %s: a move returns after three others', (kind) => {
  let played: PlayedMove[] = []
  const series: string[] = []
  for (let i = 0; i < 200; i++) {
    played = playNext(kind, played, () => ((i * 37) % 100) / 100)
    const { move } = played[played.length - 1]
    expect(series.slice(-3)).not.toContain(move)
    series.push(move)
  }
  if (kind === 'thinking') expect(new Set(series)).toEqual(new Set(STEP_MOVES))
})

it('dances faster while compacting', () => {
  expect(playNext('compacting')[0].seconds).toBeLessThan(playNext('thinking')[0].seconds)
})

it('has keyframes for every move', () => {
  const css = readFileSync('src/renderer/styles/globals.css', 'utf8')
  for (const move of STEP_MOVES) expect(css).toContain(`@keyframes adf-step-${move} {`)
})
