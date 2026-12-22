import { z } from 'zod'
import { zodToJsonSchema } from 'zod-to-json-schema'
import { FORM_CONTENT_TYPE, FormHintSchema } from '../../../shared/types/form-hints.types'
import { DOCS_GUIDES_URL } from '../../../shared/constants/adf-defaults'
import type { Tool } from '../tool.interface'
import type { AdfWorkspace } from '../../adf/adf-workspace'
import type { ToolResult, ToolProviderFormat } from '../../../shared/types/tool.types'
import type { InboxMessage } from '../../../shared/types/adf-v02.types'
import { isLoopbackHostname, isLoopbackIp } from '../../utils/ssrf-guard'
import { isUrlRecipient, urlRecipientError } from '../../utils/message-recipient'

const InputSchema = z.object({
  recipient: z
    .string()
    .min(1)
    .optional()
    .describe('DID of the recipient agent (e.g., "did:key:..."). Required unless parent_id is provided, in which case the runtime resolves recipient from the inbox message. For adapter recipients use the format "type:id" (e.g., "telegram:123").'),
  address: z
    .string()
    .url()
    .optional()
    .describe('Delivery URL for mesh recipients (e.g., "http://127.0.0.1:7295/agents/agent-handle/inbox"). Required unless parent_id is provided or sending to an adapter recipient.'),
  content: z
    .string()
    .min(1)
    .describe('The message content to send.'),
  content_type: z
    .string()
    .optional()
    .describe(`MIME type of content when it is not plain text/markdown. "application/vnd.adf.form+json": structured questionnaire — native surfaces on telegram (form JSON REQUIRES a render choice: "poll" | "compact" | "per_question"); plain-text questionnaire elsewhere. "text/html": HTML body — honored by email and telegram; plain text elsewhere. Contract violations fail the send with the reason. Full per-adapter reference (addressing, form schema + render contracts, answer flow, support matrix): fetch ${DOCS_GUIDES_URL}/channels.md`),
  subject: z
    .string()
    .optional()
    .describe('Optional subject line for the message.'),
  thread_id: z
    .string()
    .optional()
    .describe('Thread ID for grouping related messages into a conversation thread. Auto-inherited from parent message if parent_id is provided.'),
  parent_id: z
    .string()
    .optional()
    .describe('Message ID for threading/replies. To reply to an inbound message, set this to the inbox message id and omit recipient/address — the runtime resolves both from the parent (from becomes recipient, reply_to becomes address — a loopback reply_to from a remote peer is routed to the host it was received from), keeping the reply in the originating channel/chat. Putting the sender in recipient instead can misroute group/channel replies.'),
  attachments: z
    .array(z.string())
    .optional()
    .describe('File paths within this agent\'s file store to attach (e.g. ["data.csv", "results/output.json"]).'),
  meta: z
    .record(z.unknown())
    .optional()
    .describe('Metadata included in the message payload. Encrypted along with content — only the recipient can read it. Use for private structured data between sender and recipient.'),
  message_meta: z
    .record(z.unknown())
    .optional()
    .describe('Metadata on the outer message. Always cleartext — visible to relays and intermediaries. Use for routing hints (e.g. { forward_to: "did:key:..." }), PoW proofs, TTL, priority. Email: { reply_all: true, cc: [...], bcc: [...] }, see channels.md (linked in content_type).')
})

function isLoopbackUrlHost(hostname: string): boolean {
  return isLoopbackIp(hostname) || isLoopbackHostname(hostname)
}

/**
 * Delivery address for a parent_id reply.
 *
 * Normally the parent's signed reply_to. Remote senders build reply_to before
 * they know the delivery route, so cross-host mesh packets commonly carry
 * http://127.0.0.1:<port>/... — posting there hits THIS runtime, not the sender.
 * The HTTP ingress (mesh-server rewriteLoopbackHost) stores the transport-
 * observed form as return_path. Prefer it only when it is exactly that rewrite:
 *   - the row arrived over the mesh (adapter rows carry wire-sourced
 *     return_path values, e.g. an email Return-Path header — never trusted);
 *   - reply_to's host is loopback and return_path's host is not;
 *   - everything but the host (scheme, credentials, port, path, query) matches
 *     the signed reply_to, so the reply still goes to the sender-declared
 *     endpoint, just on the host the packet actually came from.
 * Non-loopback reply_to, same-host delivery (no rewrite) and same-runtime
 * delivery (no return_path) keep reply_to unchanged.
 */
export function resolveParentReplyAddress(
  parentMsg: Pick<InboxMessage, 'reply_to' | 'return_path' | 'source'>
): string | undefined {
  const replyTo = parentMsg.reply_to || undefined
  const returnPath = parentMsg.return_path
  if (!replyTo || !returnPath || parentMsg.source !== 'mesh') return replyTo
  let declared: URL
  let observed: URL
  try {
    declared = new URL(replyTo)
    observed = new URL(returnPath)
  } catch {
    return replyTo
  }
  if (!isLoopbackUrlHost(declared.hostname) || isLoopbackUrlHost(observed.hostname)) return replyTo
  const rewritten = new URL(declared.toString())
  rewritten.hostname = observed.hostname
  return rewritten.toString() === observed.toString() ? returnPath : replyTo
}

export type SendMessageFn = (
  recipient: string,
  address: string | undefined,
  content: string,
  subject?: string,
  threadId?: string,
  parentId?: string,
  attachments?: string[],
  meta?: Record<string, unknown>,
  messageMeta?: Record<string, unknown>,
  contentType?: string
) => Promise<{ success: boolean; messageId?: string; statusCode?: number; error?: string }>

export type SendModeCheckFn = () => {
  sendMode: 'proactive' | 'respond_only' | 'listen_only'
  isMessageTriggered: boolean
}

/**
 * Resolves a bare handle against the local mesh registry.
 *
 * Returns:
 *   - `{ ok: true, address, did? }` — handle matched a local agent that is reachable from the caller's scope.
 *   - `{ ok: false, reason }` — handle matched a local agent, but the caller's scope is below the recipient's visibility tier.
 *   - `null` — no local agent has this handle.
 *
 * The closure also applies the visibility check so the tool surfaces the same reason strings
 * that the HTTP path would produce at 403 time.
 */
export type ResolveLocalHandleFn = (handle: string) =>
  | { ok: true; address: string; did?: string }
  | { ok: false; reason: string }
  | null

/**
 * Tool that allows an agent to send a message to another agent.
 * Bound to a specific agent via constructor injection.
 */
export class SendMessageTool implements Tool {
  readonly name = 'msg_send'
  readonly description =
    'Send a message to another agent. Modes: (1) recipient DID + address for direct remote send; (2) parent_id to reply (runtime resolves recipient and address from the inbox row); (3) bare handle with no address — works only for locally-registered agents on this runtime; the runtime resolves the address from the handle and enforces the recipient\'s visibility tier. For remote agents, always provide an explicit address from agent_discover. Adapter recipients use "type:id" (e.g. "telegram:123").'
  readonly inputSchema = InputSchema
  readonly category = 'communication' as const

  private sendFn: SendMessageFn
  private checkFn: SendModeCheckFn
  private resolveLocalHandleFn: ResolveLocalHandleFn | null

  constructor(sendFn: SendMessageFn, checkFn: SendModeCheckFn, resolveLocalHandleFn?: ResolveLocalHandleFn) {
    this.sendFn = sendFn
    this.checkFn = checkFn
    this.resolveLocalHandleFn = resolveLocalHandleFn ?? null
  }

  async execute(input: unknown, workspace: AdfWorkspace): Promise<ToolResult> {
    const parsed = input as z.infer<typeof InputSchema>
    let { recipient, address } = parsed
    const { content, content_type, subject, parent_id, attachments, meta, message_meta } = parsed
    let { thread_id } = parsed

    // Typed form content is validated at send time so the agent gets an
    // immediate, actionable error instead of a buried adapter log line.
    if (content_type === FORM_CONTENT_TYPE) {
      let formJson: unknown
      try {
        formJson = JSON.parse(content)
      } catch {
        return {
          content: `content_type is ${FORM_CONTENT_TYPE} but content is not valid JSON.`,
          isError: true
        }
      }
      const formCheck = FormHintSchema.safeParse(formJson)
      if (!formCheck.success) {
        const issue = formCheck.error.issues[0]
        return {
          content: `Invalid form content: ${issue ? `${issue.path.join('.')}: ${issue.message}` : 'schema mismatch'}. Form schema: fetch ${DOCS_GUIDES_URL}/channels.md`,
          isError: true
        }
      }
    }

    // Resolve recipient, address, and thread_id from parent_id if not provided
    if (parent_id) {
      const parentMsg = workspace.getInboxMessageById(parent_id)
      if (!parentMsg) {
        return {
          content: `No inbox message found with id "${parent_id}". Cannot resolve recipient.`,
          isError: true
        }
      }
      // Use || (not ??) so an empty-string `from` (identity-less legacy rows) falls through to sender_alias.
      if (!recipient) recipient = parentMsg.from || parentMsg.sender_alias || ''
      if (!address) address = resolveParentReplyAddress(parentMsg)
      if (!thread_id && parentMsg.thread_id) thread_id = parentMsg.thread_id
      if (!thread_id) thread_id = parent_id
    }

    if (!recipient) {
      if (parent_id) {
        return {
          content: `Parent inbox message "${parent_id}" has no sender identifier (its \`from\` and \`sender_alias\` are both empty). Pass \`recipient\` explicitly.`,
          isError: true
        }
      }
      return {
        content: 'Either recipient or parent_id is required.',
        isError: true
      }
    }

    // A URL is never a recipient: the DID goes in recipient, the inbox URL in
    // address. Without this, "http://host/..." read as adapter "http".
    if (isUrlRecipient(recipient)) {
      return { content: urlRecipientError(recipient), isError: true }
    }

    // Bare-handle shortcut: if the recipient is a bare handle (no `:`) and no
    // address was provided, try resolving it against locally-registered agents.
    // This is intentionally local-only — remote addressing requires agent_discover
    // discovery plus an explicit address. Asymmetry is documented in the tool description.
    const isBareHandle = !recipient.startsWith('did:') && !recipient.includes(':')
    if (isBareHandle && !address && !parent_id) {
      const resolved = this.resolveLocalHandleFn?.(recipient) ?? null
      if (!resolved) {
        return {
          content: `msg_send: no local agent with handle "${recipient}". For remote agents, provide an explicit address from agent_discover.`,
          isError: true
        }
      }
      if (!resolved.ok) {
        return {
          content: `msg_send: ${resolved.reason} (recipient "${recipient}")`,
          isError: true
        }
      }
      address = resolved.address
      if (resolved.did) recipient = resolved.did
    }

    // Recipient + address accepted unconditionally: the address is the delivery mechanism,
    // the recipient is whatever the sender calls the receiver (handle, DID, label). No identity
    // claim is made by the send. Adapter-prefixed recipients route internally and need no address.
    // parent_id replies came through the resolver above. Everything else is rejected.
    //
    // Known sharp edge: a bare string like `http://foo.com` passes the `includes(':')` check and
    // is treated as adapter `"http"`; it will fail loudly at adapter dispatch. Adapter-registry
    // lookup is a follow-up.
    const isAdapterRecipient = !recipient.startsWith('did:') && recipient.includes(':')
    if (!address && !isAdapterRecipient && !parent_id) {
      return {
        content: 'msg_send requires address, adapter-prefixed recipient, or parent_id.',
        isError: true
      }
    }

    // Enforce messaging mode
    const { sendMode, isMessageTriggered } = this.checkFn()

    if (sendMode === 'listen_only') {
      return {
        content: 'This agent is configured with messaging mode "listen_only" and cannot send messages.',
        isError: true
      }
    }

    if (sendMode === 'respond_only' && !isMessageTriggered) {
      // Check if this is a reply to a valid inbox message
      let isValidReply = false
      if (parent_id) {
        isValidReply = workspace.getInboxMessageById(parent_id) !== null
      }

      if (!isValidReply) {
        return {
          content:
            'This agent is configured with messaging mode "respond_only" and can only send messages when replying to a message in the inbox (use parent_id parameter) or during a turn triggered by an incoming message.',
          isError: true
        }
      }
    }

    const result = await this.sendFn(recipient, address, content, subject, thread_id, parent_id, attachments, meta, message_meta, content_type)
    if (!result.success) {
      return {
        content: result.error ?? 'Failed to send message.',
        isError: true
      }
    }

    const attachLabel = attachments && attachments.length > 0 ? ` with ${attachments.length} attachment(s)` : ''
    const statusLabel = result.statusCode != null ? ` Status: ${result.statusCode}.` : ''
    return {
      content: `Message sent to ${recipient}.${statusLabel}${attachLabel}`,
      isError: false
    }
  }

  toProviderFormat(): ToolProviderFormat {
    return {
      name: this.name,
      description: this.description,
      input_schema: zodToJsonSchema(this.inputSchema) as Record<string, unknown>
    }
  }
}
