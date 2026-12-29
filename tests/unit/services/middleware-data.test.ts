import { expect, it } from 'vitest'
import { inboxData, outboxData } from '../../../src/main/services/middleware-data'

/** A remote sender chooses the attachments: an error per entry would take seconds for one large message. */
it('many unusable attachments give one error at most', () => {
  const message = { from: 'a', to: 'b', payload: { content: 'x', attachments: Array.from({ length: 1000 }, () => ({ content_type: [] })) } }
  expect(inboxData.safeParse(message).success).toBe(true)
  expect(outboxData.safeParse({ message, transport: { address: 'http://b.invalid' } }).error?.issues).toMatchObject([
    { path: ['message', 'payload', 'attachments'], message: 'Expected a list of attachments, each with a filename' },
  ])
})
