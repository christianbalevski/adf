/**
 * The names of an agent's working directories come from the shared resolver
 * alone. Here it names them after their endpoint: every command follows it,
 * and the short stored name finds nothing.
 */
import { describe, expect, it, vi } from 'vitest'
import type * as ComputeTargets from '../../../src/shared/utils/compute-targets'

vi.mock('../../../src/shared/utils/compute-targets', async (original) => {
  const real = await original<typeof ComputeTargets>()
  const resolveExecutionTargetAliases: typeof real.resolveExecutionTargetAliases = targets => {
    const endpoints = real.resolveExecutionTargetAliases(targets.filter(t => real.registeredEndpoint(t.id) === t.id))
    const used = new Map<string, number>()
    return targets.map(target => {
      const endpoint = endpoints.find(e => e.target.id === real.registeredEndpoint(target.id))!.alias
      if (real.registeredEndpoint(target.id) === target.id) return { target, alias: endpoint }
      const full = endpoint + '--' + target.alias
      const n = (used.get(full) ?? 0) + 1
      used.set(full, n)
      return { target, alias: n > 1 ? full + '-' + n : full }
    })
  }
  return { ...real, resolveExecutionTargetAliases }
})

import { formatCompute, runCompute } from '../../../src/main/cli/compute'
import { computeAgent } from '../../../src/main/services/compute-inventory'
import type { AgentConfig } from '../../../src/shared/types/adf-v02.types'

function runtime() {
  const target = (name: string) => ({ id: 'id-' + name, name, alias: 'docker-' + name, engine: 'docker', kind: 'local-container', containerRef: name, workdir: '/w' })
  const state = {
    config: { id: 'a1', name: 'researcher', tools: [], compute: { enabled: false, allowed_targets: ['shared', 'id-box', 'id-box#logs:/var/log'], default_target: 'shared' } } as unknown as AgentConfig,
    copies: [] as unknown[],
  }
  const run = (...args: string[]) => runCompute(args, async (method, path, body) => {
    if (path.startsWith('/compute/containers')) return { containers: [], agents: [computeAgent(state.config)] }
    if (path === '/settings/compute') return { value: { executionTargets: [target('box'), target('web')] } }
    if (path.endsWith('/transfer')) { state.copies.push(body); return { transfer: {} } }
    if (method === 'PUT') state.config = structuredClone(body as AgentConfig)
    return { config: structuredClone(state.config), revision: 1 }
  })
  return { state, run }
}

describe('a working directory by its full name', () => {
  it('is what the listings show', async () => {
    const { run } = runtime()
    await expect(run('workdir', 'a1')).resolves.toMatchObject({ workdirs: [{ id: 'id-box#logs:/var/log', alias: 'docker-box--logs', workdir: '/var/log' }] })
    expect(formatCompute(await run('agents'))).toContain('shared, docker-box, docker-box--logs')
    expect(formatCompute(await run('list'))).toContain('docker-box--logs')
  })

  it('is what cp, default= and remove take; the short name is refused', async () => {
    const { state, run } = runtime()
    await run('cp', 'a1', 'docker-box--logs:a', 'vfs:a')
    expect(state.copies).toEqual([{ from: 'docker-box--logs', to: 'vfs', path: 'a' }])
    await expect(run('cp', 'a1', 'logs:a', 'vfs:a')).rejects.toThrow('docker-box--logs')
    await run('agent', 'a1', 'default=docker-box--logs')
    expect(state.config.compute?.default_target).toBe('id-box#logs:/var/log')
    await expect(run('agent', 'a1', 'default=logs')).rejects.toThrow('Unknown target logs')
    await expect(run('workdir', 'a1', 'remove', 'logs')).rejects.toThrow('Registered: docker-box--logs')
    await expect(run('workdir', 'a1', 'remove', 'docker-box--logs')).rejects.toThrow('researcher: from docker-box--logs to shared')
    await run('workdir', 'a1', 'remove', 'docker-box--logs', '--yes')
    expect(state.config.compute?.allowed_targets).toEqual(['shared', 'id-box'])
  })

  it('add answers with it, and allows one short name on two targets but not twice on one', async () => {
    const { run } = runtime()
    await expect(run('workdir', 'a1', 'add', 'docker-box', 'logs', '/other')).rejects.toThrow('already in use')
    await expect(run('workdir', 'a1', 'add', 'docker-web', 'logs', '/logs', 'default=logs', '--yes')).resolves.toMatchObject({
      compute: { default_target: 'id-web#logs:/logs' }, workdirs: [{ alias: 'docker-box--logs' }, { alias: 'docker-web--logs' }] })
  })
})
