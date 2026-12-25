import { AgentNetworks } from '../../../src/main/services/agent-network'
import { describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

vi.mock('electron', () => {
  const dir = join(tmpdir(), `adf-mesh-inbox-${process.pid}`)
  return {
    app: {
      getPath: (_name: string) => dir,
      on: () => {},
      getName: () => 'adf-mesh-inbox-test',
      getVersion: () => '0.0.0-test',
    },
    safeStorage: {
      isEncryptionAvailable: () => false,
      encryptString: (s: string) => Buffer.from(s, 'utf-8'),
      decryptString: (b: Buffer) => b.toString('utf-8'),
    },
    shell: { openExternal: async () => {} },
    ipcMain: { handle: () => {}, on: () => {}, removeHandler: () => {}, removeAllListeners: () => {} },
    BrowserWindow: class {},
    dialog: {},
  }
})

import { MeshManager } from '../../../src/main/runtime/mesh-manager'
import { ToolRegistry } from '../../../src/main/tools/tool-registry'
import { registerBuiltInTools } from '../../../src/main/tools/built-in/register-built-in-tools'
import type { AgentConfig } from '../../../src/shared/types/adf-v02.types'

/** Minimal config — registerAgent only reads handle/messaging/tools. */
function makeConfig(): AgentConfig {
  return {
    adf_version: '0.2',
    id: 'agent-1-id',
    name: 'agent-1',
    handle: 'agent-1',
    tools: [
      { name: 'msg_read', enabled: true, visible: true },
      { name: 'msg_list', enabled: true, visible: true },
      { name: 'msg_update', enabled: true, visible: true },
      { name: 'msg_send', enabled: true, visible: true },
    ],
  } as unknown as AgentConfig
}

function register(
  mesh: MeshManager,
  filePath: string,
  config: AgentConfig,
  registry: ToolRegistry,
): void {
  mesh.registerAgent(
    filePath,
    config,
    registry,
    { _cardBuilder: undefined } as never, // workspace: only _cardBuilder is assigned here
    {} as never,                          // triggerEvaluator
    null,
    null,
    null,
    null,
  )
}

describe('mesh unregister keeps non-mesh inbox tools registered', () => {
  const filePath = join(tmpdir(), 'adf-mesh-inbox', 'agent-1.adf')

  it('leaves msg_read/msg_list/msg_update in the registry and drops only mesh-bound tools', () => {
    const registry = new ToolRegistry()
    registerBuiltInTools(registry, new AgentNetworks())
    expect(registry.get('msg_read')).toBeDefined()

    const mesh = new MeshManager([], new AgentNetworks())
    mesh.enableMesh()
    register(mesh, filePath, makeConfig(), registry)

    expect(registry.get('msg_send')).toBeDefined()
    expect(registry.get('agent_discover')).toBeDefined()

    mesh.unregisterAgent(filePath)

    // Regression: these are plain built-ins the mesh never provided, so an
    // agent that keeps running off the mesh keeps them.
    expect(registry.get('msg_read')).toBeDefined()
    expect(registry.get('msg_list')).toBeDefined()
    expect(registry.get('msg_update')).toBeDefined()

    // Mesh-bound instances are still torn down.
    expect(registry.get('msg_send')).toBeUndefined()
    expect(registry.get('agent_discover')).toBeUndefined()
  })

  it('unregister removes the ws_* tools and connections; a re-register binds fresh instances', () => {
    const registry = new ToolRegistry()
    registerBuiltInTools(registry, new AgentNetworks())

    const mesh = new MeshManager([], new AgentNetworks())
    // An empty stub is enough: the ws_* tools only touch the manager inside
    // their callbacks.
    const wsUnregister = vi.fn()
    mesh.setWsConnectionManager({ unregisterAgent: wsUnregister, registerAgent: vi.fn() } as never)
    mesh.enableMesh()

    const fp = join(tmpdir(), 'adf-mesh-inbox', 'agent-3.adf')
    register(mesh, fp, makeConfig(), registry)

    const sendBefore = registry.get('msg_send')
    const wsBefore = registry.get('ws_connect')
    expect(sendBefore).toBeDefined()
    expect(wsBefore).toBeDefined()

    mesh.unregisterAgent(fp)
    expect(wsUnregister).toHaveBeenCalledTimes(1)
    for (const name of ['msg_send', 'agent_discover', 'ws_connect', 'ws_disconnect', 'ws_connections', 'ws_send']) {
      expect(registry.get(name)).toBeUndefined()
    }
    expect(registry.get('msg_read')).toBeDefined()

    register(mesh, fp, makeConfig(), registry)
    // msg_send closes over the per-registration config + isMessageTriggeredFn
    // and ws_connect over the WsConnectionManager instance.
    expect(registry.get('msg_send')).toBeDefined()
    expect(registry.get('msg_send')).not.toBe(sendBefore)
    expect(registry.get('ws_connect')).toBeDefined()
    expect(registry.get('ws_connect')).not.toBe(wsBefore)
  })

  it('survives a disableMesh() sweep', () => {
    const registry = new ToolRegistry()
    registerBuiltInTools(registry, new AgentNetworks())

    const mesh = new MeshManager([], new AgentNetworks())
    mesh.enableMesh()
    register(mesh, join(tmpdir(), 'adf-mesh-inbox', 'agent-2.adf'), makeConfig(), registry)
    mesh.disableMesh()

    expect(registry.get('msg_read')).toBeDefined()
    expect(registry.get('msg_send')).toBeUndefined()
  })
})
