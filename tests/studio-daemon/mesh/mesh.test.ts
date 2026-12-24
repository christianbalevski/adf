import { describe, it } from 'vitest'
import { scenarioTests } from '../harness/scenario-tests'
import { MESH_SCENARIOS } from './scenarios'

/**
 * Parity, mesh scenarios (tracker W3-D): the fleet map with two running agents
 * and a stopped one, the emergency stop, and a message one running agent sends
 * another that triggers a turn there (the mesh in one daemon, not only at
 * MeshManager level).
 */
scenarioTests('mesh', MESH_SCENARIOS)

describe('studio-daemon: mesh, not recorded yet', () => {
  // The daemon-mode bridge is unit-tested in tests/backend/daemon-mode-bridge.test.ts.
  it.todo('inter-agent-message: a message agent-1 sends agent-2 over the mesh shows in the open agent-2')

  // Studio maps the compute_phase push topic to COMPUTE_CONTAINER_PHASE
  // unchanged (tests/backend/daemon-mode-fleet.test.ts). Neither compute fake
  // (a machine without Podman) goes through a phase.
  it.todo('compute-phase: the phase pushes of an agent container (needs a phase-emitting compute fake)')
})
