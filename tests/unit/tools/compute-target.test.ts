import { describe, expect, it } from 'vitest'
import { availableTargets, resolveTarget, type ComputeCapabilities } from '../../../src/main/tools/built-in/compute-target'
import {
  activeTargetIds, assignedTargets, isExecutionTarget, nextExecutionTargetAlias, registeredEndpoint, resolveExecutionTargetAliases, targetRegistration, withRegistrationBases,
} from '../../../src/shared/utils/compute-targets'
import type { ExecutionTarget } from '../../../src/shared/types/compute.types'

function caps(overrides: Partial<ComputeCapabilities> = {}): ComputeCapabilities {
  return {
    hasIsolated: false,
    hasShared: true,
    hasHost: false,
    agentId: 'agent-1',
    ...overrides,
  }
}

describe('compute target resolution', () => {
  it('uses the configured external target without adding a new tool surface', () => {
    const capabilities = caps({
      externalTargets: {
        'docker-python-tools': {
          id: 'target-python',
          name: 'Python tools',
          kind: 'local-container',
          engine: 'docker',
          containerRef: 'python-tools',
          workdir: '/workspace',
        },
      },
      allowedTargets: ['shared', 'docker-python-tools'],
      defaultTarget: 'docker-python-tools',
    })

    expect(availableTargets(capabilities)).toEqual(['shared', 'docker-python-tools'])
    expect(resolveTarget(undefined, capabilities)).toBe('docker-python-tools')
    expect(resolveTarget('shared', capabilities)).toBe('shared')
  })

  it('does not expose external when the trusted target cannot be resolved', () => {
    const capabilities = caps({ allowedTargets: ['shared', 'docker-missing'], defaultTarget: 'docker-missing' })
    expect(availableTargets(capabilities)).toEqual(['shared'])
    expect(() => resolveTarget(undefined, capabilities)).toThrow('Configured compute target')
    expect(() => resolveTarget('docker-missing', capabilities)).toThrow('No target with this name is assigned to you')
  })

  it('never grants registered external targets to legacy agents without an allowlist', () => {
    const capabilities = caps({
      externalTargets: {
        'docker-private': {
          id: 'target-private', name: 'Private', kind: 'local-container', engine: 'docker',
          containerRef: 'private', workdir: '/workspace',
        },
      },
    })
    expect(availableTargets(capabilities)).toEqual(['shared'])
  })
})

describe('the reserved target name vfs', () => {
  const docker = (id: string, extra: Partial<ExecutionTarget> = {}): ExecutionTarget =>
    ({ id, name: id, kind: 'local-container', engine: 'docker', containerRef: id, workdir: '/app', ...extra }) as ExecutionTarget
  const names = (targets: ExecutionTarget[]) => resolveExecutionTargetAliases(targets).map(({ alias }) => alias)

  it('is never given to a target, and a saved target that has it stays usable', () => {
    const saved = docker('old', { alias: 'vfs' })
    expect(isExecutionTarget(saved)).toBe(true)
    expect(isExecutionTarget({ ...saved, id: 'vfs' })).toBe(true)
    expect(names([saved])[0]).toMatch(/^docker-vfs-[a-z0-9]+$/)
    expect(nextExecutionTargetAlias('vfs', 'docker', [saved])).toBe('docker-vfs')
  })

  it('leaves every other name with its machine, whatever the order and whatever is removed', () => {
    const renamed = docker('old', { alias: 'vfs', name: 'old' })
    const others = [docker('b', { name: 'old' }), docker('c', { name: 'old' }), docker('d', { alias: 'vfs' }), docker('e', { alias: 'docker-vfs' })]
    const [name] = names([renamed])
    for (let at = 0; at <= 2; at++) {
      const list = [...others.slice(0, at), renamed, ...others.slice(at)]
      const byId = Object.fromEntries(resolveExecutionTargetAliases(list).map(({ alias, target }) => [target.id, alias]))
      expect(byId).toEqual({ old: name, b: 'docker-old', c: 'docker-old-2', d: 'vfs-2', e: 'docker-vfs' })
      for (const gone of others.slice(0, 2)) expect(names(list.filter((t) => t !== gone))).toContain(name)
    }
  })

  it('cannot be registered by an agent, and a saved registration keeps working while its endpoint is assigned', () => {
    const id = 'web#vfs:/data'
    expect(targetRegistration(id)).toBeUndefined()
    expect(targetRegistration('web#data:/data')).toMatchObject({ alias: 'data' })
    expect(withRegistrationBases([id])).toEqual(['web', id])
    expect(activeTargetIds([id])).toEqual([])
    const assigned = assignedTargets([docker('web')], ['web', id])
    expect(assigned.at(-1)).toMatchObject({ id, containerRef: 'web', workdir: '/data' })
    expect(names(assigned)).toEqual(['docker-web', expect.stringMatching(/^docker-vfs-/)])
    expect(registeredEndpoint(id)).toBe('web')
  })
})
