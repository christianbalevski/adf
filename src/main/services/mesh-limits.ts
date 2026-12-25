/**
 * Size limits of messages between runtimes. A sender is always told when a
 * limit refuses its message: nothing over a limit is sent and called delivered.
 */

const MIB = 1024 * 1024

/** Decoded size of one inline attachment (ALF spec, Message Size: 25 MB). */
export const MAX_INLINE_ATTACHMENT_BYTES = 25 * MIB

/**
 * Request body of the ALF inbox route. Inline attachments travel as base64 (4
 * bytes per 3), so 25 MiB of files needs about 33.4 MiB of JSON; the rest is
 * room for the envelope. Other routes keep Fastify's 1 MiB default.
 */
export const MESH_INBOX_BODY_LIMIT = 34 * MIB

/** Answer to a message delivered over HTTP: `{ message_id }`. */
export const DELIVERY_RESPONSE_MAX_BYTES = 64 * 1024

/**
 * One WebSocket message, sent or received. A 25 MB ALF message is 45 MB on
 * the wire when it is encrypted: base64 inside base64.
 */
export const MAX_WS_PAYLOAD_BYTES = 64 * MIB

/** Handshake messages are far smaller; a longer frame is not parsed as one. */
export const MAX_AUTH_FRAME_BYTES = 4096

/** What a client may send before its handshake ends. One that sends more is disconnected. */
export const MAX_PENDING_MESSAGES = 100
export const MAX_PENDING_BYTES = MIB

/** Unsent bytes at which a socket whose peer does not read is closed. */
export const MAX_BUFFERED_BYTES = 256 * MIB

/** `bytes` for an error message, e.g. "65.2 MiB". */
export const mib = (bytes: number): string => `${Number((bytes / MIB).toFixed(1))} MiB`
