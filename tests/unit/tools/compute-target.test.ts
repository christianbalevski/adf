import { describe, expect, it } from 'vitest'
import { availableTargets, resolveTarget, type ComputeCapabilities } from '../../../src/main/tools/built-in/compute-target'
import {
  activeTargetIds, assignedTargets, isExecutionTarget, nextExecutionTargetAlias, resolveExecutionTargetAliases, targetRegistration, withRegistrationBases,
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
    expect(() => resolveTarget('docker-missing', capabilities)).toThrow('Authorize this registered target')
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
    expect(names([saved])).toEqual(['docker-old'])
    expect(nextExecutionTargetAlias('vfs', 'docker', [saved])).toBe('docker-vfs')
  })

  it('a renamed target does not take the name of another one, whatever the order', () => {
    const renamed = docker('old', { alias: 'vfs', name: 'web' })
    expect(names([renamed, docker('web')])).toEqual(['docker-web-2', 'docker-web'])
    expect(names([docker('web'), renamed])).toEqual(['docker-web', 'docker-web-2'])
  })

  it('cannot be registered by an agent, and a saved registration keeps working while its endpoint is assigned', () => {
    const id = 'web#vfs:/data'
    expect(targetRegistration(id)).toBeUndefined()
    expect(targetRegistration('web#data:/data')).toMatchObject({ alias: 'data' })
    expect(withRegistrationBases([id])).toEqual(['web', id])
    expect(activeTargetIds([id])).toEqual([])
    const assigned = assignedTargets([docker('web')], ['web', id])
    expect(assigned.at(-1)).toMatchObject({ id, containerRef: 'web', workdir: '/data' })
    expect(names(assigned)).toEqual(['docker-web', 'docker-vfs'])
  })
})
