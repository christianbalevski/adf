import type { OutboxStatus } from '../types/adf-v02.types'

/**
 * Why a sent message was not delivered, or what it waits for, for the owner:
 * only what its outbox row holds. Null when there is nothing to explain.
 */
export function outboxReason(status: OutboxStatus, code?: number | null): string | null {
  if (status === 'pending') return 'Waiting for the recipient to answer.'
  if (status !== 'failed') return null
  switch (code) {
    case null:
    case undefined: return 'Not delivered. The message does not record why: see the answer to the msg_send call that sent it.'
    case 400: return 'Refused by the recipient (HTTP 400): it does not accept the format or the signature of the message.'
    case 403: return 'Refused by the recipient (HTTP 403): its allow or block list, its visibility or its security settings do not accept this agent.'
    case 404: return 'Not delivered (HTTP 404): there is no agent at this address.'
    case 413: return 'Refused by the recipient (HTTP 413): the message is too large.'
    default: return `Not delivered: the recipient answered HTTP ${code}.`
  }
}
