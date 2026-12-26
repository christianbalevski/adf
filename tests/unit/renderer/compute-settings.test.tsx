/**
 * Settings → Compute (inventory, defaults, external targets) and the agent's
 * Compute form, mounted with effects running (support/host-render.ts).
 */
import { NETWORK_LIMIT_NOTE } from '../../../src/shared/utils/agent-network'
import React from 'react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_AGENT_CONFIG } from '../../../src/shared/constants/adf-defaults'
import { POLICY_DEFAULTS, inheritsWorkspace } from '../../../src/shared/utils/compute-policy'
import type { ComputeConfig } from '../../../src/shared/types/adf-v02.types'
import type { ComputePolicy, ExecutionTarget } from '../../../src/shared/types/compute.types'
import { ELEMENT_METHODS, mount, type HostNode, type Mounted } from './support/host-render'

;(globalThis as { React?: typeof React }).React = React

const openFile = vi.hoisted(() => vi.fn())
vi.mock('../../../src/renderer/hooks/useAdfFile', () => ({ useAdfFile: () => ({ openFile }) }))

const shared = { id: 'c1', name: 'adf-mcp', scope: 'shared', managed: true, running: true, status: 'Up', state: 'running', image: 'node' }
const mine = { id: 'c2', name: 'adf-bob', scope: 'dedicated', managed: true, running: false, status: 'Exited', state: 'exited', image: 'node', agentId: 'bob-id', agentName: 'bob' }
const agent = { id: 'bob-id', name: 'bob', filePath: '/agents/bob.adf', workspace: 'adf-bob', targets: ['isolated'], locked: false, host: false }
const availability = { available: true, machineRequired: false, machineRunning: true, machineExists: true, platform: 'linux', installMethods: [], prerequisites: [] }
const endpoint = (name: string): ExecutionTarget => ({ id: 'id-' + name, name, alias: 'docker-' + name, engine: 'docker', kind: 'local-container', containerRef: name, workdir: '/w' })

let mounted: Mounted | undefined
let stored: { policy: ComputePolicy; executionTargets: ExecutionTarget[]; hostAccessEnabled: boolean }
let inventory: () => Promise<unknown>
const setSettings = vi.fn()
const api = {
  runtimeId: undefined,
  computeListContainers: () => inventory(),
  computeStatus: async () => ({ status: 'running', activeAgents: [] }),
  computeSetup: async () => ({ success: true, availability }),
  computeRebuildContainer: vi.fn(),
  computeTestExecutionTarget: vi.fn(),
  computeCheckNetwork: vi.fn(),
  onContainerPhase: () => () => {},
  getSettings: async () => ({ compute: structuredClone(stored) }),
  setSettings,
}

const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); await new Promise(resolve => setTimeout(resolve, 0)) }
const textOf = (n: HostNode): string => n.type === '#text' ? n.text ?? '' : n.children.map(textOf).join('')
const visible = (n: HostNode) => { for (let p: HostNode | undefined = n; p; p = p.parent) if (p.type === 'dialog') return false; return true }
const button = (label: string) => {
  const found = mounted!.find(n => n.type === 'button' && (n.props['aria-label'] === label || textOf(n) === label || (label === 'Advanced' && textOf(n).startsWith(label))))
  if (!found.length) throw new Error('No button ' + label + ' in ' + mounted!.text())
  return found[0]
}
const click = async (label: string) => {
  const node = button(label)
  expect(node.props.disabled, label).toBeFalsy()
  ;(node.props.onClick as (e: unknown) => unknown)({ preventDefault() {}, stopPropagation() {}, target: node })
  await settle()
}
const field = (label: string) => mounted!.find(n => n.props['aria-label'] === label)[0]
const change = async (node: HostNode, value: unknown) => {
  ;(node.props.onChange as (e: unknown) => void)({ target: typeof value === 'boolean' ? { checked: value } : { value } })
  await settle()
}

// Settings imports most of the renderer. The first load can outlast a test's timeout.
beforeAll(async () => { await import('../../../src/renderer/components/settings/SettingsPage') }, 60_000)
beforeEach(() => {
  vi.stubGlobal('window', { location: { search: '' }, adfApi: api, addEventListener() {}, removeEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) })
  vi.stubGlobal('document', { hidden: false, addEventListener() {}, removeEventListener() {}, documentElement: { classList: { add() {}, remove() {}, toggle() {} } } })
  vi.stubGlobal('localStorage', { getItem: () => null, setItem() {}, removeItem() {} })
  stored = { policy: { ...POLICY_DEFAULTS }, executionTargets: [], hostAccessEnabled: false }
  inventory = async () => ({ containers: [shared, mine], agents: [agent], uncheckedAgents: 0, policy: stored.policy })
  openFile.mockReset()
  api.computeRebuildContainer.mockReset()
  api.computeTestExecutionTarget.mockReset()
  api.computeCheckNetwork.mockReset()
  // The runtime merges compute keys, and policy keys within them.
  setSettings.mockReset().mockImplementation(async ({ compute }: { compute: { policy?: Partial<ComputePolicy> } }) => {
    stored = { ...stored, ...compute, policy: { ...stored.policy, ...compute.policy } }
    return { success: true }
  })
})
afterEach(() => { mounted?.unmount(); mounted = undefined; vi.useRealTimers(); vi.unstubAllGlobals() })

async function computeTab() {
  const { ComputeTab } = await import('../../../src/renderer/components/settings/SettingsPage')
  const { SettingsSaveProvider, SettingsToasts } = await import('../../../src/renderer/components/settings/settings-save')
  const { ComputeReviewHost } = await import('../../../src/renderer/components/settings/compute-review')
  const noop = () => {}
  function Page() {
    const [policy, setPolicy] = React.useState(stored.policy)
    const [executionTargets, setExecutionTargets] = React.useState(stored.executionTargets)
    const props = {
      computeEnvStatus: { status: 'running', activeAgents: [] }, setComputeEnvStatus: noop,
      computeHostAccessEnabled: false, setComputeHostAccessEnabled: noop, computeMcpOnHost: false, setComputeMcpOnHost: noop,
      computeHostApproved: [], revokeHostServer: noop, containerPackages: '', setContainerPackages: noop,
      machineCpus: 2, setMachineCpus: noop, machineMemoryMb: 2048, setMachineMemoryMb: noop,
      containerMemoryMb: 4096, setContainerMemoryMb: noop, containerImage: 'node', setContainerImage: noop,
      policy, setPolicy, loaded: true, executionTargets, setExecutionTargets,
    } as unknown as React.ComponentProps<typeof ComputeTab>
    return <><SettingsSaveProvider api={api}><ComputeTab {...props} /><SettingsToasts /></SettingsSaveProvider><ComputeReviewHost /></>
  }
  mounted = mount(<Page />)
  await settle()
  expect(mounted.errors).toEqual([])
}

describe('Workspace defaults', () => {
  it('saves only the edited keys and then shows what another client changed', async () => {
    stored.policy.vmNetwork = 'public'
    await computeTab()
    await click('Advanced')
    // Meanwhile, `adf compute settings vmNetwork=none`.
    stored.policy = { ...stored.policy, vmNetwork: 'none' }
    await change(field('Idle minutes · 0 to keep running'), '30')
    await click('Save defaults')
    expect(setSettings).toHaveBeenCalledWith({ compute: { policy: { idleMinutes: 30 } } })
    expect(stored.policy).toMatchObject({ vmNetwork: 'none', idleMinutes: 30 })
    expect(field('Guest network').props.value).toBe('none')
    expect(button('Save defaults').props.disabled).toBe(true)
  })

  it('asks before allowing the public network', async () => {
    await computeTab()
    await change(field('Guest network'), 'public')
    await click('Save defaults')
    expect(setSettings).not.toHaveBeenCalled()
    await click('Allow')
    expect(setSettings).toHaveBeenCalledWith({ compute: { policy: { vmNetwork: 'public' } } })
  })
})

describe('Inventory', () => {
  it('lists an agent whose config cannot be read, with the reason, next to the others', async () => {
    const problem = "This agent's config can't be read: it is nested more than 200 levels deep."
    inventory = async () => ({ containers: [shared, mine], agents: [agent], uncheckedAgents: 1, unreadableAgents: [{ name: 'deep', filePath: '/agents/deep.adf', problem }], policy: stored.policy })
    await computeTab()
    await click('Agents (2)')
    expect(mounted!.text()).toContain('bob')
    expect(mounted!.text()).toContain('deep')
    expect(mounted!.text()).toContain(problem)
  })

  it('an agent whose config cannot be read is on one page only', async () => {
    const problem = "This agent's config can't be read."
    const agents = Array.from({ length: 14 }, (_, i) => ({ ...agent, id: 'id-' + i, name: 'agent-' + i }))
    const unreadableAgents = [1, 2, 3].map(i => ({ name: 'broken-' + i, filePath: '/agents/broken-' + i + '.adf', problem }))
    inventory = async () => ({ containers: [shared], agents, uncheckedAgents: 3, unreadableAgents, policy: stored.policy })
    await computeTab()
    await click('Agents (17)')
    const listed = () => unreadableAgents.map(a => a.name).filter(name => mounted!.text().includes(name))
    expect(listed()).toEqual(['broken-1'])
    expect(mounted!.text()).toContain('1 – 15 of 17')
    await click('Next')
    expect(listed()).toEqual(['broken-2', 'broken-3'])
    expect(mounted!.text()).toContain('16 – 17 of 17')
  })

  it('keeps an environment’s actions off while it rebuilds, after its dialog is dismissed', async () => {
    let finish!: (r: unknown) => void
    api.computeRebuildContainer.mockReturnValue(new Promise(resolve => { finish = resolve }))
    await computeTab()
    await click('More actions for adf-bob')
    await click('Rebuild')
    await click('Delete and rebuild')
    expect(api.computeRebuildContainer).toHaveBeenCalledWith({ name: 'adf-bob' })
    const dialog = mounted!.find(n => n.type === 'dialog' && textOf(n).includes('Rebuild adf-bob?'))[0]
    ;(dialog.props.onClose as () => void)()
    await settle()
    expect(mounted!.text()).not.toContain('Rebuild adf-bob?')
    expect(button('Start adf-bob').props.disabled).toBe(true)
    expect(button('More actions for adf-bob').props.disabled).toBe(true)
    expect(field('Select adf-bob').props.disabled).toBe(true)
    expect(button('Stop adf-mcp').props.disabled).toBe(false)
    finish({ success: true, recreated: true })
    await settle()
    expect(button('Start adf-bob').props.disabled).toBe(false)
  })

  it('clears a refresh error once a refresh succeeds', async () => {
    const good = inventory
    inventory = async () => { throw new Error('podman timed out') }
    await computeTab()
    expect(mounted!.text()).toContain('podman timed out')
    inventory = good
    await click('Refresh')
    expect(mounted!.text()).not.toContain('podman timed out')
    expect(mounted!.text()).toContain('adf-mcp')
  })

  describe('Configure', () => {
    const configure = async () => {
      const { useAppStore } = await import('../../../src/renderer/stores/app.store')
      useAppStore.setState({ showSettings: true, rightPanel: null, agentSubTab: 'loop' } as never)
      await computeTab()
      const agentsView = mounted!.find(n => n.type === 'button' && /^Agents \(/.test(textOf(n)))[0]
      ;(agentsView.props.onClick as () => void)()
      await settle()
      await click('Configure bob')
      return useAppStore.getState()
    }

    it('opens the agent’s config', async () => {
      openFile.mockResolvedValue({ success: true, filePath: agent.filePath })
      expect(await configure()).toMatchObject({ showSettings: false, rightPanel: 'agent', agentSubTab: 'config' })
      expect(openFile.mock.calls[0][0]).toBe(agent.filePath)
    })

    it.each([
      ['a refused open', { success: false, error: 'Kept your unsaved changes open' }],
      ['an agent sent to another window', undefined],
      ['an open that a later one replaced', { success: false, overtaken: true, error: 'A later open replaced this one.' }],
    ])('%s stays in Settings, not on the previous agent’s config', async (_name, result) => {
      openFile.mockResolvedValue(result)
      expect(await configure()).toMatchObject({ showSettings: true, agentSubTab: 'loop' })
      const refused = !!result && !('overtaken' in result)
      expect(mounted!.text().includes('Kept your unsaved changes open')).toBe(refused)
    })
  })
})

describe('External targets', () => {
  it('adds to the list stored now, not the one this page loaded', async () => {
    stored.executionTargets = [endpoint('old')]
    await computeTab()
    await click('Advanced')
    await click('Add target')
    const input = (placeholder: string) => mounted!.find(n => n.props.placeholder === placeholder)[0]
    await change(input('Local Python tools'), 'Box')
    await change(input('my-running-container'), 'box')
    api.computeTestExecutionTarget.mockImplementation(async () => {
      stored.executionTargets = [endpoint('new')] // `adf compute forget` and `add` during the probe
      return { success: true, containerId: 'a'.repeat(64) }
    })
    await click('Test and add')
    expect(stored.executionTargets.map(t => t.name)).toEqual(['new', 'Box'])
  })

  it('removes one target without restoring or dropping others', async () => {
    stored.executionTargets = [endpoint('one'), endpoint('two')]
    await computeTab()
    await click('Advanced')
    stored.executionTargets = [endpoint('one'), endpoint('three')]
    await click('Remove')
    expect(stored.executionTargets.map(t => t.name)).toEqual(['three'])
  })
})

describe('A setting that moves where agents run commands', () => {
  const uses = (name: string, compute: ComputeConfig) => ({ ...agent, id: name, name, targets: compute.allowed_targets ?? [], compute })
  const noDefault = (...ids: string[]) => ({ enabled: false, host_access: true, allowed_targets: ids })
  let agents: unknown[]
  let uncheckedAgents: number | undefined
  beforeEach(() => {
    agents = []
    uncheckedAgents = 0
    stored.executionTargets = [endpoint('web'), endpoint('lab')]
    inventory = async () => ({ containers: [shared], agents, uncheckedAgents, policy: stored.policy })
  })
  // The page's own dialogs have a Cancel too. This one is mounted last.
  const cancel = async () => {
    ;(mounted!.find(n => n.type === 'button' && textOf(n) === 'Cancel').at(-1)!.props.onClick as () => void)()
    await settle()
  }
  const forgetWeb = async () => {
    await computeTab()
    await click('Advanced')
    ;(mounted!.find(n => n.type === 'button' && textOf(n) === 'Remove')[0].props.onClick as () => void)()
    await settle()
  }
  const names = () => stored.executionTargets.map(t => t.name)
  const write = async (compute: Record<string, unknown>) => {
    const { writeSettings } = await import('../../../src/renderer/components/settings/settings-save')
    const { ComputeReviewHost } = await import('../../../src/renderer/components/settings/compute-review')
    mounted ??= mount(<ComputeReviewHost />)
    const result = writeSettings({ compute }, api)
    await settle()
    return result
  }

  const inherit = { networkEdit: { agentId: 'ada', rule: { mode: 'inherit' } } }
  const limited = (...ids: string[]) => ({ ...uses('ada', noDefault(...ids)), savedNetwork: { mode: 'offline' } })

  it.each([['unlimited', 'From the agent file · Offline'], ['allowlist', 'covers its subdomains']])('changes the limit from a template to %s', async (mode, shown) => {
    agents = [{ ...uses('ada', noDefault('shared')), templateNetwork: { mode: 'offline' }, activeNetwork: { mode: 'offline' } }]
    await computeTab()
    await click('Agents (1)')
    await click('Network limit for ada')
    await change(field('Network limit'), mode)
    if (mode === 'allowlist') await change(field('Allowed sites'), 'a.org b.org')
    expect(mounted!.text()).toContain(shown)
    if (mode === 'allowlist') expect(mounted!.text()).toContain(NETWORK_LIMIT_NOTE)
    await click('Save limit')
    expect(mounted!.text()).toContain(mode === 'allowlist' ? 'will be able to open a.org, b.org' : 'will have no network limit. This opens any address')
    await click(mode === 'allowlist' ? 'Save' : 'Lift limit')
    expect(setSettings).toHaveBeenCalledExactlyOnceWith({ compute: { networkEdit: { agentId: 'ada', rule: mode === 'allowlist' ? { mode, domains: ['a.org', 'b.org'] } : { mode } } } })
  })

  it('shows only what is saved as the limit after a restart, also after Cancel', async () => {
    const domains = Array.from({ length: 200 }, (_, i) => i + '.org')
    agents = [{ ...uses('ada', noDefault('shared')), templateNetwork: { mode: 'allowlist', domains }, activeNetwork: { mode: 'offline', unreadable: true } }]
    await computeTab()
    await click('Agents (1)')
    await click('Network limit for ada')
    const shown = 'Now · Offline, because the limit could not be read After the runtime restarts · Allowed sites: ' + domains.slice(0, 10).join(', ') + ' and 190 more'
    expect(mounted!.text()).toContain(shown)
    await change(field('Network limit'), 'unlimited')
    await click('Save limit')
    expect(mounted!.text()).toContain('Lift the network limit?')
    await cancel()
    expect(mounted!.text()).toContain(shown)
    expect(mounted!.text()).not.toContain('11.org')
    expect(setSettings).not.toHaveBeenCalled()
  })

  it('names a wrong site before it asks anything', async () => {
    agents = [{ ...uses('ada', noDefault('shared')), templateNetwork: { mode: 'offline' } }]
    api.computeCheckNetwork.mockRejectedValue(new Error('Error invoking remote method \'adf:compute:check-network\': DaemonError: "a" is not a site.'))
    await computeTab()
    await click('Agents (1)')
    await click('Network limit for ada')
    await change(field('Network limit'), 'allowlist')
    await change(field('Allowed sites'), 'a')
    await click('Save limit')
    expect(api.computeCheckNetwork).toHaveBeenCalledExactlyOnceWith({ mode: 'allowlist', domains: ['a'] })
    expect(textOf(mounted!.find(n => n.props.role === 'alert')[0])).toBe('"a" is not a site.')
    expect(mounted!.text()).not.toContain('will be able to open')
    expect(setSettings).not.toHaveBeenCalled()
  })

  it('reviews network and host restoration once in the agent editor', async () => {
    stored.hostAccessEnabled = true
    agents = [limited('host')]
    await computeTab()
    await click('Agents (1)')
    await click('Network limit for ada')
    await change(field('Network limit'), 'unlimited')
    await click('Save limit')
    expect(mounted!.text()).toContain('Lift the network limit?')
    expect(mounted!.text()).toContain('"ada": from the private workspace to the host')
    expect(setSettings).not.toHaveBeenCalled()
    await click('Lift and use the host')
    expect(setSettings).toHaveBeenCalledExactlyOnceWith({ compute: { networkEdit: { agentId: 'ada', rule: { mode: 'unlimited' } } } })
  })

  it('reviews a newly restored host default again before saving', async () => {
    stored.hostAccessEnabled = true
    agents = [limited('shared')]
    const result = write(inherit)
    await settle()
    expect(mounted!.text()).toContain('from the private workspace to the shared container')
    agents = [limited('host')]
    await click('Lift limit')
    expect(mounted!.text()).toContain('from the private workspace to the host')
    await click('Cancel')
    expect(await result).toEqual({ ok: false, error: 'You canceled the change.' })
    expect(setSettings).not.toHaveBeenCalled()
  })

  it('warns about restored access even when the default remains isolated', async () => {
    stored.hostAccessEnabled = true
    agents = [{ ...limited('isolated', 'host'), compute: { ...noDefault('isolated', 'host'), enabled: true } }]
    const saved = write(inherit)
    await settle()
    expect(mounted!.text()).toContain('no network limit')
    expect(mounted!.text()).toContain('including the host')
    await click('Lift limit')
    expect(await saved).toEqual({ ok: true })
  })

  it('says once, before a new limit is saved, that the agent’s own provider keeps working', async () => {
    const offline = { networkEdit: { agentId: 'ada', rule: { mode: 'offline' } } }
    const ada = uses('ada', { ...noDefault('isolated'), enabled: true })
    agents = [{ ...ada, ownModelSetup: true }]
    const saved = write(offline)
    await settle()
    expect(mounted!.text().split('has its own provider key or parameters; they keep working')).toHaveLength(2)
    await click('Save')
    expect(await saved).toEqual({ ok: true })
    agents = [ada]
    expect(await write(offline)).toEqual({ ok: true })
  })

  it('keeps template limits and only asks about newly allowed sites', async () => {
    agents = [{ ...limited('host'), templateNetwork: { mode: 'allowlist', domains: ['example.org'] } }]
    const saved = write(inherit)
    await settle()
    expect(mounted!.text()).toContain('example.org')
    expect(mounted!.text()).not.toContain('host')
    await click('Save')
    expect(await saved).toEqual({ ok: true })
    agents = [{ ...limited('host'), templateNetwork: { mode: 'offline' } }]
    expect(await write(inherit)).toEqual({ ok: true })
  })

  it('does not forget a target when that would put an agent on the host', async () => {
    stored.hostAccessEnabled = true
    agents = [uses('ada', noDefault('id-web', 'host')), uses('bob', noDefault('shared'))]
    await forgetWeb()
    expect(names()).toEqual(['web', 'lab'])
    expect(mounted!.text()).toContain('Not saved: This would make the host the default of "ada".')
    expect(mounted!.text()).toContain('"ada": from "web" (docker-web) to the host')
    expect(mounted!.text()).not.toContain('"bob"')
  })

  it.each([['this agent', 'shared'], ['these agents', 'host']])('names %s when it refuses, also beside one that moves elsewhere', async (who, other) => {
    stored.hostAccessEnabled = true
    agents = [uses('ada', noDefault('id-web', 'host')), uses('bob', noDefault('id-web', other))]
    await forgetWeb()
    expect(names()).toEqual(['web', 'lab'])
    expect(mounted!.text()).toContain(`"bob": from "web" (docker-web) to the ${other === 'shared' ? 'shared container' : other}`)
    expect(mounted!.text()).toContain(`Choose another default environment for ${who} first.`)
  })

  it('names every agent, the old and the new place before it forgets a target, and keeps it on Cancel', async () => {
    agents = [uses('ada', noDefault('id-web', 'shared')), uses('eve', { ...noDefault('id-web', 'id-lab'), default_target: 'id-web' })]
    uncheckedAgents = 2
    await forgetWeb()
    expect(mounted!.text()).toContain('"ada": from "web" (docker-web) to the shared container')
    expect(mounted!.text()).toContain('"eve": from "web" (docker-web) to no target (they would fail)')
    expect(mounted!.text()).toContain('2 agents could not be checked')
    expect(setSettings).not.toHaveBeenCalled()
    await cancel()
    expect(mounted!.text()).toContain('Not saved: You canceled the change.')
    expect(names()).toEqual(['web', 'lab'])
    await click('Remove')
    expect(mounted!.text()).toContain('This removes "web" (docker-web). This changes where commands run')
    await click('Remove target')
    expect(names()).toEqual(['lab'])
    // Answered by the save that worked.
    expect(mounted!.text()).not.toContain('Not saved')
  })

  it('asks before host access moves an agent to the host', async () => {
    agents = [uses('ada', noDefault('host', 'id-web'))]
    const saved = write({ hostAccessEnabled: true })
    await settle()
    expect(mounted!.text()).toContain('"ada": from "web" (docker-web) to the host')
    expect(stored.hostAccessEnabled).toBe(false)
    await click('Save')
    expect(await saved).toEqual({ ok: true })
    expect(stored.hostAccessEnabled).toBe(true)
  })

  it('says so when the agents cannot be read, and still lets the owner decide', async () => {
    inventory = async () => { throw new Error('podman timed out') }
    const saved = write({ hostAccessEnabled: true })
    await settle()
    expect(mounted!.text()).toContain('could not be checked (podman timed out)')
    await click('Save')
    expect(await saved).toEqual({ ok: true })
  })

  it('asks again when an agent changed while the question was open, and saves nothing over other settings', async () => {
    agents = [uses('ada', noDefault('host', 'id-web'))]
    const saved = write({ hostAccessEnabled: true })
    await settle()
    agents = [...agents, uses('eve', noDefault('host', 'id-lab'))]
    await click('Save')
    expect(mounted!.text()).toContain('"eve": from "lab" (docker-lab) to the host')
    expect(setSettings).not.toHaveBeenCalled()
    stored.executionTargets = [endpoint('web')]
    await click('Save')
    expect(await saved).toEqual({ ok: false, error: 'The runtime’s compute settings changed in the meantime.' })
    expect(setSettings).not.toHaveBeenCalled()
  })

  it('does not ask about settings that move nobody', async () => {
    agents = [uses('ada', { ...noDefault('id-web'), default_target: 'id-web' })]
    expect(await write({ hostAccessEnabled: false, policy: { idleMinutes: 5 } })).toEqual({ ok: true })
    expect(await write({ executionTargets: [...stored.executionTargets, endpoint('new')] })).toEqual({ ok: true })
  })
})

describe('The agent’s Compute form', () => {
  const onChange = vi.fn()
  const form = async (compute: ComputeConfig | undefined) => {
    onChange.mockReset()
    const { AgentComputeEnvironments } = await import('../../../src/renderer/components/agent/AgentComputeEnvironments')
    mounted = mount(<AgentComputeEnvironments config={{ ...DEFAULT_AGENT_CONFIG, id: 'bob-id', compute }} name="Ada" targets={[]} api={api as never} machine="this computer"
      onChange={onChange} onHostPermission={() => {}} onEnableCommands={() => {}} onSettings={() => {}} />)
    await settle()
  }
  const checkbox = (label: string) => {
    const row = mounted!.find(n => n.type === 'label' && textOf(n).startsWith(label) && visible(n))[0]
    return row.children.find(n => n.type === 'input')!
  }

  it('a host grant keeps an agent on the runtime default', async () => {
    stored.policy.workspace = 'private'
    await form({ enabled: false, browser: false })
    await change(checkbox('Host machine'), true)
    const next = onChange.mock.calls[0][0] as ComputeConfig
    expect(next).toEqual({ enabled: false, browser: false, host_access: true })
    expect(inheritsWorkspace(next)).toBe(true)
  })

  it('an inherited target list can’t be edited until the policy is known', async () => {
    inventory = async () => { throw new Error('Podman is not responding') }
    await form({ enabled: false })
    expect(checkbox('Private Podman container')).toMatchObject({ props: { disabled: true } })
    expect(checkbox('Host machine').props.disabled).toBe(false)
    mounted!.unmount()
    // An explicit list does not depend on the policy.
    await form({ enabled: true, allowed_targets: ['isolated', 'shared'], default_target: 'isolated' })
    expect(checkbox('Private Podman container').props.disabled).toBe(false)
  })

  it('choosing a workspace never adds host commands to an MCP-only grant without asking', async () => {
    await form({ enabled: false, host_access: true, allowed_targets: ['shared'], default_target: 'shared' })
    await change(field('Workspace'), 'private')
    await click('Change default')
    expect(onChange.mock.calls[0][0]).toMatchObject({ host_access: true, allowed_targets: ['isolated'] })
    onChange.mockReset()
    await change(field('Workspace'), 'inherit')
    expect(onChange).not.toHaveBeenCalled()
    await click('Allow host access')
    expect(onChange).toHaveBeenCalledWith({ enabled: false, host_access: true })
  })

  const ask = () => mounted!.find(n => n.type === 'dialog' && textOf(n).includes('Change where commands run'))[0]

  it('unticking the default asks, names both, and saves only after a yes', async () => {
    await form({ enabled: true, allowed_targets: ['isolated', 'shared'], default_target: 'isolated' })
    await change(checkbox('Private Podman container'), false)
    expect(textOf(ask())).toContain('"Ada": from the private workspace to the shared container')
    expect(onChange).not.toHaveBeenCalled()
    await click('Change default')
    expect(onChange.mock.calls[0][0]).toMatchObject({ allowed_targets: ['shared'], default_target: 'shared' })
  })

  it('unticking the last target beside the host saves nothing and says why', async () => {
    stored.hostAccessEnabled = true
    await form({ enabled: true, host_access: true, allowed_targets: ['isolated', 'host'], default_target: 'isolated' })
    await change(checkbox('Private Podman container'), false)
    expect(onChange).not.toHaveBeenCalled()
    expect(textOf(mounted!.root)).toContain('Choose it under Default environment first')
    // The panel is long: each refusal scrolls into view, the second one too.
    const scrolled = vi.spyOn(ELEMENT_METHODS, 'scrollIntoView')
    for (const times of [1, 2]) {
      await change(checkbox('Private Podman container'), false)
      expect(scrolled).toHaveBeenCalledTimes(times)
    }
    scrolled.mockRestore()
  })

  it('shows the IDs of missing targets cleaned and shortened, and removes the one that was clicked', async () => {
    const ids = ['gone\u202eevomeR', 'x'.repeat(1200)]
    await form({ enabled: true, allowed_targets: ['isolated', ...ids], default_target: 'isolated' })
    expect(mounted!.text()).toContain('Unavailable · gone\uFFFDevomeR')
    expect(mounted!.text()).not.toMatch(/\u202e|x{200}/)
    const labels = mounted!.find(n => n.type === 'button' && textOf(n) === 'Remove').map(n => String(n.props['aria-label']))
    expect(labels[0]).toBe('Remove gone\uFFFDevomeR')
    expect(labels[1].length).toBeLessThan(200)
    await click(labels[1])
    expect((onChange.mock.calls[0][0] as ComputeConfig).allowed_targets).toEqual(['isolated', ids[0]])
  })

  it('a default the owner picks is saved without a second question', async () => {
    await form({ enabled: true, allowed_targets: ['isolated', 'shared'], default_target: 'isolated' })
    await change(mounted!.find(n => n.type === 'select' && n.props.value === 'isolated')[0], 'shared')
    expect(ask()).toBeUndefined()
    expect(onChange.mock.calls[0][0]).toMatchObject({ allowed_targets: ['isolated', 'shared'], default_target: 'shared' })
  })
})
