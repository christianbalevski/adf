// Read just the initial, unencrypted TLS ClientHello (RFC 8446 §§4.1.2, 5.1
// and RFC 6066 §3). Keep the original records intact for the client's TLS
// stack. No destination or address supplied separately by the guest is used.
function invalid(): never { throw new Error('Expected a TLS ClientHello with a server name') }

function parseHello(hello: Buffer): string {
  let pos = 34 // legacy_version + random
  function vector(width: 1 | 2) {
    const size = hello.readUIntBE(pos, width)
    pos += width
    if (pos + size > hello.length) invalid()
    const bytes = hello.subarray(pos, pos + size)
    pos += size
    return bytes
  }
  if (hello.readUInt16BE() !== 0x0303 || vector(1).length > 32) invalid()
  const suites = vector(2)
  if (!suites.length || suites.length % 2 || !vector(1).length) invalid()
  const extensions = vector(2)
  if (pos !== hello.length) invalid()
  pos -= extensions.length
  let host: string | undefined
  while (pos < hello.length) {
    const type = hello.readUInt16BE(pos)
    pos += 2
    const body = vector(2)
    if (type !== 0) continue
    // One ServerNameList, containing exactly one host_name. Decode as latin1
    // before checking ASCII, so high bits can never alias an approved name.
    if (host || body.readUInt16BE() !== body.length - 2 || body[2] !== 0 ||
        body.readUInt16BE(3) !== body.length - 5) invalid()
    const name = body.toString('latin1', 5)
    if (!/^[a-zA-Z0-9.-]{1,253}$/.test(name)) invalid()
    host = name.toLowerCase()
  }
  return host ?? invalid()
}

/** Both the underlying stream and the handshake may be fragmented. Bound
 * storage per stream and do not reparse partial records on each byte. */
export function clientHelloReader() {
  const records = Buffer.allocUnsafe(65536)
  let used = 0
  let offset = 0
  let size = 0
  let total: number | undefined
  const parts: Buffer[] = []
  return (chunk: Buffer) => {
    const copied = chunk.copy(records, used)
    used += copied
    while (used - offset >= 5) {
      if (records[offset] !== 22 || records[offset + 1] !== 3 ||
          records[offset + 2] < 1 || records[offset + 2] > 3) invalid()
      const length = records.readUInt16BE(offset + 3)
      if (!length || length > 16384) invalid()
      if (offset + 5 + length > used) break
      const part = records.subarray(offset + 5, offset + 5 + length)
      if (!parts.length && part[0] !== 1) invalid()
      parts.push(part)
      offset += 5 + length
      size += length
      if (size < 4) continue
      total ??= Buffer.concat(parts, 4).readUIntBE(1, 3) + 4
      if (total > records.length || size > total) invalid()
      if (size === total) {
        const host = parseHello(Buffer.concat(parts, size).subarray(4))
        return { host, initial: records.subarray(0, used), rest: chunk.subarray(copied) }
      }
    }
    if (used === records.length) invalid()
    return undefined
  }
}
