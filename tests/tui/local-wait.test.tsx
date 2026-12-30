import React from 'react'
import { Text } from 'ink'
import { afterEach, expect, it, vi } from 'vitest'
import type { DaemonClient } from '../../src/main/tui/api/client'
import { useLocalWait } from '../../src/main/tui/models/waiting'
import { renderTui, type RenderedTui } from './fixtures/render'

let ui: RenderedTui | null = null
afterEach(() => { ui?.unmount(); ui = null })

const MODEL = 'org/model-GGUF:Q8_0'
const state = { engine: { status: 'running' }, models: [{ id: MODEL, name: 'model', status: 'loaded', promptProgress: 0.49 }] }

function Probe({ client, provider }: { client: DaemonClient; provider: string }) {
  return <Text>[{useLocalWait(client, { provider, model_id: MODEL }, true) ?? 'nothing'}]</Text>
}

it('says how far a local model is in reading the prompt', async () => {
  const localModels = vi.fn(async () => state)
  ui = renderTui(<Probe client={{ localModels } as unknown as DaemonClient} provider="local" />)
  await ui.waitFor(f => f.includes('[Reading the prompt… 49%]'))
})

it('asks nothing for a hosted model', async () => {
  const localModels = vi.fn(async () => state)
  ui = renderTui(<Probe client={{ localModels } as unknown as DaemonClient} provider="p1" />)
  await ui.waitFor(f => f.includes('[nothing]'))
  expect(localModels).not.toHaveBeenCalled()
})
