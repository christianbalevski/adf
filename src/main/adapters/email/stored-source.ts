/** An attachment whose decoded bytes are saved as a file. */
export interface SavedAttachment {
  path: string
  mimeType: string
  content: Buffer
}

interface MimePart {
  /** Inside a signed or encrypted part, whose exact bytes matter. */
  sealed: boolean
  encoding: string
  start: number
  end: number
}

const LF = 0x0a
const CR = 0x0d
const DASH = 0x2d
const EQUALS = 0x3d
const MAX_DEPTH = 32
/** The parser returns these as message text unless marked as an attachment. */
const TEXT_TYPES = ['', 'text/plain', 'text/html', 'message/delivery-status']
/** Bytes compared before other work gets a turn. */
const COMPARE_SLICE = 1024 * 1024

/**
 * The email source to store with the inbox row. Bodies of attachments that are
 * saved as files are replaced by a line naming the file; all other bytes stay.
 * A body is only removed after its bytes were compared with the saved file, so
 * a wrong guess about the structure keeps data and never loses it. `saved` must
 * be in document order.
 */
export async function buildStoredSource(source: Buffer, saved: SavedAttachment[]): Promise<string> {
  saved = saved.filter(attachment => attachment.content.length > 0)
  const parts: MimePart[] = []
  if (saved.length === 0 || !collectParts(source, 0, source.length, 0, false, parts)) return source.toString('utf-8')

  const kept: Buffer[] = []
  let copied = 0
  let next = 0
  for (const part of parts) {
    if (next === saved.length) break
    // Both lists are in document order. A part that is not a file is passed over.
    const { path, mimeType, content } = saved[next]
    if (!await holds(source, part, content)) continue
    next++
    const note = Buffer.from(
      `[Attachment body removed. Saved as "${path}" (${mimeType}, ${content.length} bytes)]`.replace(/\p{Cc}/gu, ' ')
    )
    if (part.sealed || note.length >= part.end - part.start) continue
    kept.push(source.subarray(copied, part.start), note)
    copied = part.end
  }
  kept.push(source.subarray(copied))
  return Buffer.concat(kept).toString('utf-8')
}

/**
 * Append the attachment parts between `start` and `limit` in document order.
 * Returns false when the structure is not clear.
 */
function collectParts(
  source: Buffer, start: number, limit: number, depth: number, sealed: boolean, parts: MimePart[]
): boolean {
  if (depth > MAX_DEPTH) return false
  const bodyStart = findBody(source, start, limit)
  if (bodyStart < 0) return false
  let end = limit
  if (depth > 0) {
    // The line break before a delimiter belongs to the delimiter.
    end -= source[limit - 2] === CR ? 2 : 1
    end = Math.max(end, bodyStart)
  }
  const headers = readHeaders(source.toString('latin1', start, bodyStart))
  if (!headers) return false

  if (!headers.type.startsWith('multipart/')) {
    // An inline message is parsed as part of this one, not as an attachment.
    if (headers.type === 'message/rfc822' && headers.disposition === 'inline') {
      return collectParts(source, bodyStart, limit, depth + 1, sealed, parts)
    }
    // A single-part message is stored as it is.
    const isText = TEXT_TYPES.includes(headers.type) && ['', 'inline'].includes(headers.disposition)
    if (depth > 0 && !isText) parts.push({ sealed, encoding: headers.encoding, start: bodyStart, end })
    return true
  }
  sealed ||= headers.type === 'multipart/signed' || headers.type === 'multipart/encrypted'
  if (!headers.boundary) return false

  const body = source.subarray(0, end)
  const delimiter = Buffer.from(`--${headers.boundary}`, 'latin1')
  let childStart = -1
  for (let at = body.indexOf(delimiter, bodyStart); at >= 0; at = body.indexOf(delimiter, at + 1)) {
    if (at > bodyStart && body[at - 1] !== LF) continue
    let lineEnd = at + delimiter.length
    const closing = body[lineEnd] === DASH && body[lineEnd + 1] === DASH
    if (closing) lineEnd += 2
    if (body[lineEnd] === CR) lineEnd++
    if (lineEnd < end && body[lineEnd] !== LF) continue

    if (childStart >= 0 && !collectParts(source, childStart, at, depth + 1, sealed, parts)) return false
    if (closing) return childStart >= 0
    childStart = lineEnd + 1
  }
  return false // never closed
}

/** Offset after the blank line that ends the headers, or -1. */
function findBody(source: Buffer, start: number, end: number): number {
  for (let line = start; line < end;) {
    const lineEnd = source.indexOf(LF, line)
    if (lineEnd < 0 || lineEnd >= end) return -1
    if (lineEnd === line || (lineEnd === line + 1 && source[line] === CR)) return lineEnd + 1
    line = lineEnd + 1
  }
  return -1
}

function readHeaders(text: string): { type: string; boundary?: string; encoding: string; disposition: string } | null {
  const fields = new Map<string, string>()
  for (const line of text.replace(/\r?\n(?=[ \t])/g, '').split(/\r?\n/)) {
    const colon = line.indexOf(':')
    if (colon < 0) continue
    const name = line.slice(0, colon).trim().toLowerCase()
    if (!['content-type', 'content-transfer-encoding', 'content-disposition'].includes(name)) continue
    if (fields.has(name)) return null // ambiguous
    fields.set(name, line.slice(colon + 1))
  }
  const value = (name: string) => (fields.get(name) ?? '').split(';')[0].trim().toLowerCase()
  const boundary = /;\s*boundary\s*=\s*(?:"([^"\\]+)"|([^\s;"]+))/i.exec(fields.get('content-type') ?? '')
  return {
    type: value('content-type'),
    boundary: boundary?.[1] ?? boundary?.[2],
    encoding: value('content-transfer-encoding'),
    disposition: value('content-disposition')
  }
}

/** Whether the part decodes to exactly `content`. */
async function holds(source: Buffer, part: MimePart, content: Buffer): Promise<boolean> {
  if (content.length > part.end - part.start) return false
  if (part.encoding === 'base64') return isBase64Of(source, part, content)
  if (part.encoding === 'quoted-printable') return isQuotedPrintableOf(source, part, content)
  return content.equals(source.subarray(part.start, part.end))
}

const nextTurn = () => new Promise<void>(resolve => setImmediate(resolve))

/** Whether the part holds `content` in base64 and no other text. */
async function isBase64Of(source: Buffer, { start, end }: MimePart, content: Buffer): Promise<boolean> {
  let compared = 0 // base64 characters
  for (let from = start; from < end; from += COMPARE_SLICE) {
    if (from > start) await nextTurn()
    const found = source.toString('latin1', from, Math.min(from + COMPARE_SLICE, end)).replace(/[ \t\r\n]+/g, '')
    // Four characters hold three bytes, so encode from the last multiple of four.
    const skip = compared % 4
    const expected = content.toString('base64', (compared - skip) / 4 * 3, Math.ceil((compared + found.length) / 4) * 3)
    if (!expected.startsWith(found, skip)) return false
    compared += found.length
  }
  return compared === Math.ceil(content.length / 3) * 4
}

/** Whether the part holds `content` in quoted-printable. */
async function isQuotedPrintableOf(source: Buffer, { start, end }: MimePart, content: Buffer): Promise<boolean> {
  let compared = 0
  for (let i = start, turn = start + COMPARE_SLICE; i < end; i++) {
    if (i >= turn) {
      await nextTurn()
      turn = i + COMPARE_SLICE
    }
    let value = source[i]
    if (value === EQUALS) {
      if (source[i + 1] === LF) { i++; continue }
      if (source[i + 1] === CR && source[i + 2] === LF) { i += 2; continue }
      const hex = source.toString('latin1', i + 1, i + 3)
      if (!/^[0-9a-f]{2}$/i.test(hex)) return false
      value = parseInt(hex, 16)
      i += 2
    }
    if (value !== content[compared++]) return false
  }
  return compared === content.length
}
