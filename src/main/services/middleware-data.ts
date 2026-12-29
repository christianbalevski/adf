/**
 * The data that middleware may return at each point: the parts that the
 * runtime reads. Unknown fields stay. The schema of the fetch point is in
 * sys-fetch.tool.ts, next to the input of the tool.
 */
import { z } from 'zod'
import type { AlfMessage, EgressContext, HttpRequest } from '../../shared/types/adf-v02.types'

export type MiddlewareDataSchema<T> = z.ZodType<T, z.ZodTypeDef, unknown>

/** Stored as text in the inbox or the outbox. */
const field = z.union([z.string(), z.number()]).nullish()

const message = z.object({
  from: z.string().min(1),
  to: field,
  reply_to: field,
  network: field,
  payload: z.object({
    content: z.unknown().refine((content) => content != null, 'Required'),
    content_type: field,
    subject: field,
    thread_id: field,
    parent_id: field,
    attachments: z.array(z.object({ filename: z.string() }).passthrough()).nullish(),
  }).passthrough(),
}).passthrough()

export const routeData = z.object({}).passthrough() as unknown as MiddlewareDataSchema<HttpRequest>

export const inboxData = message as unknown as MiddlewareDataSchema<AlfMessage>

export const outboxData = z.object({
  message: message.extend({ to: z.string() }),
  transport: z.object({ address: z.string() }).passthrough(),
}).passthrough() as unknown as MiddlewareDataSchema<EgressContext>
