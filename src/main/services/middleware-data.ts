/**
 * The data that middleware may return at each point: the parts that the
 * runtime reads. Unknown fields stay. The schema of the fetch point is in
 * sys-fetch.tool.ts, next to the input of the tool.
 */
import { z } from 'zod'
import type { AlfMessage, EgressContext, HttpRequest } from '../../shared/types/adf-v02.types'

export type MiddlewareDataSchema<T> = z.ZodType<T, z.ZodTypeDef, unknown>

/** A text that the inbox stores. It takes a number too. */
const field = z.union([z.string(), z.number()]).nullish()

const attachment = z.object({ filename: z.string().nullish(), content_type: field }).passthrough()

const message = z.object({
  id: field,
  from: z.string().min(1),
  to: field,
  reply_to: field,
  network: field,
  meta: z.object({ owner: field, card: field }).passthrough().nullish(),
  payload: z.object({
    sender_alias: z.string().nullish(),
    recipient_alias: field,
    content: z.unknown().refine((content) => content != null, 'Required'),
    content_type: field,
    subject: field,
    thread_id: field,
    parent_id: field,
    attachments: z.array(attachment).nullish(),
  }).passthrough(),
}).passthrough()

export const routeData = z.object({}).passthrough() as unknown as MiddlewareDataSchema<HttpRequest>

export const inboxData = message as unknown as MiddlewareDataSchema<AlfMessage>

/** The recipient and the names of the files are used to deliver. An incoming file can be without a name. */
export const outboxData = z.object({
  message: message.extend({
    to: z.string(),
    payload: message.shape.payload.extend({ attachments: z.array(attachment.extend({ filename: z.string() })).nullish() }),
  }),
  transport: z.object({ address: z.string() }).passthrough(),
}).passthrough() as unknown as MiddlewareDataSchema<EgressContext>
