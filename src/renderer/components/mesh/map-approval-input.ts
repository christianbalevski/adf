import { useApprovalInput, type ApprovalInputFetch } from '../../hooks/use-approval-input'
import { mapTarget } from './runtime-fleet'

/** The arguments of a map agent's pending approval, by its ApprovalHub id. */
export function useMapApprovalInput(filePath: string, call: { approvalId?: string } | null): ApprovalInputFetch {
  const approvalId = call?.approvalId
  const fetch = useApprovalInput(approvalId ? `${filePath}|${approvalId}` : null, () => {
    const target = mapTarget(filePath)
    const api = target.api as { getApprovalInput?: (filePath: string, approvalId: string) => Promise<unknown> } | undefined
    return api?.getApprovalInput?.(target.filePath, approvalId!)
  })
  return call && !approvalId ? { status: 'unavailable', reason: 'the runtime did not send the request id' } : fetch
}
