/** An agent's working directories by the full name the shared resolver gives them. */
import { describe, expect, it } from 'vitest'
import { formatCompute, runCompute } from '../../../src/main/cli/compute'
import { computeAgent } from '../../../src/main/services/compute-inventory'
import type { AgentConfig } from '../../../src/shared/types/adf-v02.types'

function runtime(...others: string[][]) {
  const target = (name: string) => ({ id: 'id-' + name, name, alias: 'docker-' + name, engine: 'docker', kind: 'local-container', containerRef: name, workdir: '/w' })
  const config = (id: string, name: string, ids: string[]) => ({ id, name, tools: [], compute: { enabled: false, allowed_targets: ids, default_target: ids[0] } }) as unknown as AgentConfig
  const state = { config: config('a1', 'researcher', ['shared', 'id-box', 'id-box#logs:/var/log']), copies: [] as unknown[] }
  const rest = others.map((ids, i) => config('b' + i, 'other-' + i, ids))
  const run = (...args: string[]) => runCompute(args, async (method, path, body) => {
    if (path.startsWith('/compute/containers')) return { containers: [], agents: [state.config, ...rest].map(c => computeAgent(c, null, {}, false)) }
    if (path === '/settings/compute') return { value: { executionTargets: [target('box'), target('web')] } }
    if (path.startsWith('/compute/exec-log')) return { path }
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

  it('is what cp, default= and remove take; cp and default= refuse the short name', async () => {
    const { state, run } = runtime()
    await run('cp', 'a1', 'docker-box--logs:a', 'vfs:a')
    expect(state.copies).toEqual([{ from: 'docker-box--logs', to: 'vfs', path: 'a' }])
    await expect(run('cp', 'a1', 'logs:a', 'vfs:a')).rejects.toThrow('docker-box--logs')
    await run('agent', 'a1', 'default=docker-box--logs')
    expect(state.config.compute?.default_target).toBe('id-box#logs:/var/log')
    await expect(run('agent', 'a1', 'default=logs')).rejects.toThrow('Unknown target logs')
    await expect(run('workdir', 'a1', 'remove', 'log')).rejects.toThrow('Registered: docker-box--logs')
    await expect(run('workdir', 'a1', 'remove', 'docker-box--logs')).rejects.toThrow('researcher: from box / logs (docker-box--logs) to the shared container')
    await run('workdir', 'a1', 'remove', 'docker-box--logs', '--yes')
    expect(state.config.compute?.allowed_targets).toEqual(['shared', 'id-box'])
  })

  it('add answers with it, and allows one short name on two targets but not twice on one', async () => {
    const { run } = runtime()
    await expect(run('workdir', 'a1', 'add', 'docker-box', 'logs', '/other')).rejects.toThrow('already in use')
    await expect(run('workdir', 'a1', 'add', 'docker-web', 'logs', '/logs', 'default=logs', '--yes')).resolves.toMatchObject({
      compute: { default_target: 'id-web#logs:/logs' }, workdirs: [{ alias: 'docker-box--logs' }, { alias: 'docker-web--logs' }] })
  })

  it('remove takes the short name while only one directory has it', async () => {
    const { state, run } = runtime()
    await run('workdir', 'a1', 'add', 'docker-web', 'logs', '/logs', '--yes')
    await expect(run('workdir', 'a1', 'remove', 'logs')).rejects.toThrow('Use one of docker-box--logs, docker-web--logs.')
    await run('workdir', 'a1', 'remove', 'docker-web--logs')
    await run('workdir', 'a1', 'remove', 'logs')
    expect(state.config.compute?.allowed_targets).toEqual(['shared', 'id-box', 'id-web'])
  })

  it('the listing gives each agent’s own name, and asks for an ID where two agents share one', async () => {
    const { run } = runtime(['id-box', 'id-box#logs:/srv/log'], ['id-box', 'id-box#logs:/var/log'])
    const rows = await run('list') as Array<{ id: string; name: string; assigned: Array<{ name: string }> }>
    expect(rows.map(r => [r.name, r.id, r.assigned.map(a => a.name).join()])).toEqual([
      ['docker-box', 'id-box', 'researcher,other-0,other-1'], ['docker-web', 'id-web', ''],
      ['docker-box--logs', 'id-box#logs:/var/log', 'researcher,other-1'], ['docker-box--logs', 'id-box#logs:/srv/log', 'other-0'],
    ])
    await expect(run('show', 'docker-box--logs')).rejects.toThrow('Use an ID: id-box#logs:/var/log, id-box#logs:/srv/log')
    await expect(run('show', 'id-box#logs:/srv/log')).resolves.toMatchObject({ assigned: [{ name: 'other-0' }] })
    // An agent's own name means its own directory, whoever else uses it.
    await run('agent', 'a1', 'targets=shared,docker-box--logs')
    await expect(run('workdir', 'a1')).resolves.toMatchObject({ workdirs: [{ workdir: '/var/log' }] })
  })
})
