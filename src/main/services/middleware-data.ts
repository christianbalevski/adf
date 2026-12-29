/**
 * The data that middleware may return at each point: only the parts that the
 * runtime cannot do without. Unknown fields stay. A message can hold data of a
 * remote sender, so a check must stop at the first bad entry of a list. Other
 * unusable fields of a message fail when it is stored. The schema of the fetch
 * point is in sys-fetch.tool.ts, next to the input of the tool.
 */
import { z } from 'zod'
import type { AlfMessage, EgressContext, HttpRequest } from '../../shared/types/adf-v02.types'

export type MiddlewareDataSchema<T> = z.ZodType<T, z.ZodTypeDef, unknown>

const message = z.object({
  from: z.string().min(1),
  payload: z.object({ content: z.unknown().refine((content) => content != null, 'Required') }).passthrough(),
}).passthrough()

const namedFiles = z.custom((files) => files == null || (Array.isArray(files) && files.every((f) => typeof f?.filename === 'string')),
  'Expected a list of attachments, each with a filename')

export const routeData = z.object({}).passthrough() as unknown as MiddlewareDataSchema<HttpRequest>

export const inboxData = message as unknown as MiddlewareDataSchema<AlfMessage>

export const outboxData = z.object({
  message: message.extend({ to: z.string(), payload: message.shape.payload.extend({ attachments: namedFiles }) }),
  transport: z.object({ address: z.string() }).passthrough(),
}).passthrough() as unknown as MiddlewareDataSchema<EgressContext>
