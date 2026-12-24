import { vi } from 'vitest'
import { HostApprovalRequiredError, type StreamBindingManager } from '../../src/main/runtime/stream-binding-manager'
import { HostBindingGrants, type HostBindingGate } from '../../src/main/services/host-binding-grants'

// For tests about streams themselves, where the owner has allowed everything.
// The gate has its own tests (host-binding-gate.test.ts).

type BindInput = Parameters<StreamBindingManager['bind']>[0]

export const openGate: HostBindingGate = { allowed: () => true, keepOnly: () => {}, attach: () => () => {} }

/** Every declared host binding is switched on, for agents built with any settings store. */
export function allowDeclaredHostBindings(): () => void {
  const spy = vi.spyOn(HostBindingGrants.prototype, 'state').mockReturnValue('on')
  return () => spy.mockRestore()
}

/** The same request, with the owner's approval of it when it needs one. */
export async function approvedRequest(manager: Pick<StreamBindingManager, 'bind'>, input: BindInput): Promise<BindInput> {
  const hostProcess = [input.a, input.b].some(e => e.kind === 'process' && e.isolation === 'host')
  if (!hostProcess || input.declaration_id !== undefined) return input
  const asked = await manager.bind(input).then(() => null, (err: unknown) => err)
  return asked instanceof HostApprovalRequiredError ? { ...input, approval: asked.protection.request } : input
}
