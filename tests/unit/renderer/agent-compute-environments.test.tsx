import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { AgentComputeEnvironments, allowOnly, environmentStatus, reviewEdit, withoutEnvironment } from '../../../src/renderer/components/agent/AgentComputeEnvironments'
import { POLICY_DEFAULTS } from '../../../src/shared/utils/compute-policy'
import { DEFAULT_AGENT_CONFIG } from '../../../src/shared/constants/adf-defaults'
import type { ComputeConfig } from '../../../src/shared/types/adf-v02.types'
import type { ContainerSummary, ExecutionTarget, PodmanAvailability } from '../../../src/shared/types/compute.types'

;(globalThis as { React?: typeof React }).React = React

const availability: PodmanAvailability = { available: true, machineRequired: true, machineRunning: true, machineExists: true, platform: 'darwin', installMethods: [], prerequisites: [] }
const shared: ContainerSummary = { id: 'shared-id', name: 'adf-mcp', scope: 'shared', managed: true, running: true, status: 'Up', state: 'running', image: 'test' }
const box: ExecutionTarget = { id: 'box', name: 'Box', alias: 'docker-box', kind: 'local-container', engine: 'docker', containerRef: 'box', workdir: '/w' }
/** SSH to the runtime's own computer: the host by another name. */
const lab: ExecutionTarget = { id: 'lab', name: 'Lab', alias: 'ssh-lab', kind: 'local-server', engine: 'ssh', connection: 'lab', workdir: '/home/me' }
const world = (hostAccessEnabled = true) => ({ settings: { executionTargets: [box, lab], hostAccessEnabled }, policy: POLICY_DEFAULTS })
const snapshot = { availability, containers: [shared], hostAllowed: false }

describe('Compute environment status', () => {
  it('shows runtime status and blockers independently of the permission checkbox', () => {
    expect(environmentStatus('shared', false, 'agent', snapshot)).toEqual({ text: 'Running' })
    expect(environmentStatus('shared', true, 'agent', snapshot)).toEqual({ text: 'Running' })
    expect(environmentStatus('host', true, 'agent', snapshot)).toMatchObject({ text: 'Blocked by runtime settings', action: 'host' })
    expect(environmentStatus('host', false, 'agent', snapshot)).toMatchObject({ text: 'Blocked by runtime settings', action: 'host' })
    expect(environmentStatus('host', true, 'agent', { ...snapshot, hostAllowed: true })).toEqual({ text: 'Available' })
    expect(environmentStatus('isolated', false, 'agent', snapshot, undefined, { enabled: false })).toMatchObject({ text: 'Not created' })
    expect(environmentStatus('host', true, 'agent', { ...snapshot, hostAllowed: true }, undefined, { enabled: true, host_access: false })).toMatchObject({ text: 'Disabled in agent config', action: 'agent' })
  })

  it('distinguishes unavailable Podman, a stopped VM, and a stopped container', () => {
    expect(environmentStatus('shared', true, 'agent', null).text).toBe('Status unavailable')
    expect(environmentStatus('shared', true, 'agent', { ...snapshot, availability: { ...availability, available: false } })).toMatchObject({ text: 'Podman unavailable', action: 'settings' })
    expect(environmentStatus('shared', true, 'agent', { ...snapshot, availability: { ...availability, machineRunning: false } })).toMatchObject({ text: 'Podman machine stopped', action: 'settings' })
    expect(environmentStatus('shared', true, 'agent', { ...snapshot, containers: [{ ...shared, running: false, state: 'exited' }] })).toMatchObject({ text: 'Stopped', action: 'start', container: 'adf-mcp' })
  })

  it('never starts another agent’s dedicated container or a registered external target', () => {
    const dedicated = { ...shared, scope: 'dedicated' as const, agentId: 'another-agent', name: 'other', running: false, state: 'stopped' }
    expect(environmentStatus('isolated', true, 'agent', { ...snapshot, containers: [dedicated] })).toMatchObject({ text: 'Not created', action: 'settings' })
    expect(environmentStatus('external-python', true, 'agent', snapshot)).toMatchObject({ text: 'User-managed', action: 'settings' })
  })

  it('shows provisioning and failure instead of treating a running container as ready', () => {
    expect(environmentStatus('shared', true, 'agent', snapshot, { containerName: 'adf-mcp', phase: 'provisioning', detail: 'Installing packages', timestamp: 1 })).toEqual({ text: 'Setting up', detail: 'Installing packages' })
    expect(environmentStatus('shared', true, 'agent', snapshot, { containerName: 'adf-mcp', phase: 'failed', detail: 'Image pull failed', timestamp: 2 })).toMatchObject({ text: 'Setup failed', detail: 'Image pull failed', action: 'settings' })
  })
})

describe('Edits that move where an agent’s commands run', () => {
  const agent = (compute?: ComputeConfig) => ({ name: 'Ada', compute })
  const onBox: ComputeConfig = { enabled: false, host_access: true, allowed_targets: ['box', 'host', 'shared'], default_target: 'box' }

  it('names the agent, the old and the new default', () => {
    const next = allowOnly(onBox, ['host', 'shared'], world())!
    expect(next.default_target).toBe('shared')
    expect(reviewEdit(agent(onBox), next, world())).toEqual({ ask: 'This changes where commands run when they name no target:\n  "Ada": from "Box" (docker-box) to the shared container', moves: true })
  })

  it('never falls back to the host, under either of its names', () => {
    expect(allowOnly(onBox, ['host'], world())).toBeNull()
    expect(allowOnly({ ...onBox, allowed_targets: ['box', 'lab'] }, ['lab'], world())).toBeNull()
    expect(allowOnly({ ...onBox, allowed_targets: ['box', 'host', 'lab', 'shared'] }, ['host', 'lab', 'shared'], world())?.default_target).toBe('shared')
    expect(reviewEdit(agent(onBox), { ...onBox, allowed_targets: ['host'], default_target: 'host' }, world()).refused).toContain('Choose it under Default environment first')
  })

  it('takes the host when the owner picks it, and keeps it when it was picked before', () => {
    const host = { ...onBox, default_target: 'host' }
    expect(reviewEdit(agent(onBox), host, world(), 'host')).toEqual({})
    expect(allowOnly(host, ['host', 'shared'], world())?.default_target).toBe('host')
    expect(reviewEdit(agent(host), allowOnly(host, ['host', 'shared'], world())!, world())).toEqual({})
  })

  it('says so when a picked default cannot be used', () => {
    expect(reviewEdit(agent(onBox), { ...onBox, default_target: 'host' }, world(false), 'host').ask).toContain('from "Box" (docker-box) to no target (they would fail)')
  })

  it('asks when an edit stops the agent following the runtime’s default, and not when nothing moves', () => {
    expect(reviewEdit(agent(undefined), allowOnly(undefined, ['shared', 'box'], world())!, world())).toEqual({
      ask: 'This changes compute settings of:\n  "Ada": may now also use "Box" (docker-box), stays on the shared container for commands that name no target, and no longer follows the runtime’s default', moves: false,
    })
    expect(reviewEdit(agent(onBox), allowOnly(onBox, ['box', 'shared'], world())!, world())).toEqual({})
  })

  it('writes a strange agent name out', () => {
    expect(reviewEdit({ name: 'A\u202Eda', compute: onBox }, { ...onBox, default_target: 'shared' }, world()).ask).toContain('"A\\u{202e}da"')
  })
})

describe('Existing compute form', () => {
  it('unticks an endpoint together with the directories registered on it', () => {
    const allowed = ['shared', 'lab', 'lab#logs:/logs', 'farm', 'farm#lab:/x']
    expect(withoutEnvironment(allowed, 'lab')).toEqual(['shared', 'farm', 'farm#lab:/x'])
    expect(withoutEnvironment(['old', 'old#vfs:/data', 'web'], 'old')).toEqual(['web'])
    expect(withoutEnvironment(allowed, 'lab#logs:/logs')).toEqual(['shared', 'lab', 'farm', 'farm#lab:/x'])
  })

  it('preserves existing compute options and chooses a permitted default when one is removed', () => {
    const original = { enabled: true, host_access: false, browser: false, packages: { pip: ['numpy'] }, allowed_targets: ['isolated', 'shared'], default_target: 'isolated' }
    expect(allowOnly(original, ['shared', 'host'], world())).toEqual({ ...original, enabled: false, host_access: true, allowed_targets: ['shared', 'host'], default_target: 'shared' })
    expect(original.default_target).toBe('isolated')
    expect(allowOnly({ enabled: false, target: 'external-python' }, ['external-python', 'host'], world())).toEqual({ enabled: false, host_access: true, allowed_targets: ['external-python', 'host'], default_target: 'external-python' })
  })

  it.each([false, true])('shows Advanced only for registered external containers (registered: %s)', (registered) => {
    const targets = registered ? [{ id: 'python', name: 'Python', kind: 'local-container' as const, engine: 'docker' as const, containerRef: 'python-tools', workdir: '/workspace' }] : []
    const html = renderToStaticMarkup(<AgentComputeEnvironments config={DEFAULT_AGENT_CONFIG} name="Ada" targets={targets} machine="Home server" template onChange={() => {}} onHostPermission={() => {}} onEnableCommands={() => {}} onSettings={() => {}} />)
    if (registered) {
      expect(html.indexOf('Host machine')).toBeLessThan(html.indexOf('<details'))
      expect(html).toContain('Advanced · External containers')
      expect(html).toContain('Network · Target managed')
    } else {
      expect(html).not.toContain('<details')
      expect(html).not.toContain('Advanced · External containers')
    }
    expect(html).toContain('Direct access to Home server · Host network')
    expect(html).toContain('Shared MCP · Network · Bridge')
    expect(html).toContain('Default environment')
    expect(html).not.toContain('Refresh status')
    expect(html).not.toContain('Status unavailable')
    expect(html).not.toContain('Restart a running agent')
  })
})
