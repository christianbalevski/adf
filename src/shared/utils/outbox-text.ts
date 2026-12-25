import type { OutboxStatus } from '../types/adf-v02.types'

/**
 * Why a sent message was not delivered, or what it waits for, for the owner:
 * only what its outbox row holds. Only sending to an HTTP address records a code,
 * never a channel. Null when there is nothing to explain.
 */
export function outboxReason(status: OutboxStatus, code?: number | null): string | null {
  if (status === 'pending') return 'No result recorded. The message is still being sent, or ADF stopped before it finished; it is not sent again.'
  if (status !== 'failed') return null
  switch (code) {
    case null:
    case undefined: return 'Sending failed. The message does not record why; the result of the msg_send call does.'
    case 400: return 'The server at this address did not accept the message as valid.'
    case 403: return "The server at this address refused the message, for example because of an allow or block list, the agent's visibility or a signature check."
    case 404: return 'The server at this address did not find the agent. It may not be running.'
    case 413: return 'The message is larger than the server at this address accepts.'
    default: return `The server at this address answered HTTP ${code}.`
  }
}
