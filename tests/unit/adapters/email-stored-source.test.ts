import { randomBytes } from 'crypto'
import { simpleParser } from 'mailparser'
import { describe, expect, it } from 'vitest'

import { buildStoredSource } from '../../../src/main/adapters/email/stored-source'

const wrap = (data: Buffer | string) => Buffer.from(data).toString('base64').replace(/(.{76})(?=.)/g, '$1\r\n')
const file = randomBytes(3000)
const other = randomBytes(2000)

const HEAD = ['From: a@example.com', 'To: b@example.com', 'Subject: s', 'MIME-Version: 1.0']
const multipart = (type: string, boundary: string, ...parts: string[]) =>
  [`Content-Type: multipart/${type}; boundary="${boundary}"`, '', ...parts.flatMap(part => [`--${boundary}`, part]), `--${boundary}--`].join('\r\n')
const message = (body: string) => Buffer.from([...HEAD, body, ''].join('\r\n'), 'latin1')
const text = 'Content-Type: text/plain; charset=utf-8\r\n\r\nHello body'
const attachment = (name: string, data: Buffer | string, type = 'application/pdf') =>
  `Content-Type: ${type}; name="${name}"\r\nContent-Transfer-Encoding: base64\r\nContent-Disposition: attachment; filename="${name}"\r\n\r\n${wrap(data)}`
const note = (name: string, size: number, type = 'application/pdf') =>
  `[Attachment body removed. Saved as "files/${name}" (${type}, ${size} bytes)]`

/** Store the source as the adapter does, saving every attachment `save` accepts. */
async function store(source: Buffer, save: (name: string) => boolean = () => true): Promise<string> {
  const { attachments } = await simpleParser(source)
  return buildStoredSource(source, attachments
    .filter(att => save(att.filename ?? 'unnamed'))
    .map(att => ({ path: `files/${att.filename ?? 'unnamed'}`, mimeType: att.contentType, content: att.content })))
}

describe('buildStoredSource', () => {
  it('replaces only the bodies of saved attachments', async () => {
    const source = message(multipart('mixed', 'B',
      multipart('alternative', 'B2', text, 'Content-Type: text/html\r\n\r\n<p>Hello</p>'),
      attachment('a.pdf', file), attachment('b.pdf', other)))
    expect(await store(source)).toBe(source.toString()
      .replace(wrap(file), note('a.pdf', 3000)).replace(wrap(other), note('b.pdf', 2000)))
  })

  it('keeps the body of an attachment that was not saved', async () => {
    const source = message(multipart('mixed', 'B', text, attachment('a.pdf', file), attachment('b.pdf', other)))
    expect(await store(source, name => name !== 'a.pdf'))
      .toBe(source.toString().replace(wrap(other), note('b.pdf', 2000)))
    expect(await store(source, () => false)).toBe(source.toString())
  })

  it('handles inline images, attached messages, quoted-printable and plain bodies', async () => {
    const image = `Content-Type: image/png\r\nContent-ID: <img>\r\nContent-Disposition: inline; filename=i.png\r\nContent-Transfer-Encoding: base64\r\n\r\n${wrap(other)}`
    const html = 'Content-Type: text/html\r\n\r\n<img src="cid:img">'
    const attached = message(multipart('mixed', 'IN', text, attachment('deep.pdf', other))).toString().trimEnd()
    const csv = 'name;note\r\n' + 'caf=C3=A9;a=3Db long =\r\nline\r\n'.repeat(20).trimEnd()
    const log = 'one line of a log\r\n'.repeat(20)
    const csvSize = (await simpleParser(message(multipart('mixed', 'X',
      `Content-Type: text/csv\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n${csv}`)))).attachments[0].size
    const source = message(multipart('mixed', 'B',
      multipart('related', 'R', html, image),
      `Content-Type: message/rfc822; name=m.eml\r\nContent-Disposition: attachment; filename=m.eml\r\n\r\n${attached}`,
      `Content-Type: text/csv\r\nContent-Transfer-Encoding: quoted-printable\r\nContent-Disposition: attachment; filename=d.csv\r\n\r\n${csv}`,
      `Content-Type: text/plain\r\nContent-Disposition: attachment; filename=l.log\r\n\r\n${log}`))
    expect(await store(source)).toBe(source.toString()
      .replace(attached, note('m.eml', attached.length, 'message/rfc822'))
      .replace(wrap(other), note('i.png', 2000, 'image/png'))
      .replace(csv, note('d.csv', csvSize, 'text/csv'))
      .replace(log, note('l.log', log.length, 'text/plain')))
  })

  it('removes attachments of a message shown inline, and leaves its text', async () => {
    const inner = multipart('mixed', 'IN', text, attachment('deep.pdf', file))
    const source = message(multipart('mixed', 'B', text,
      `Content-Type: message/rfc822\r\nContent-Disposition: inline\r\n\r\nSubject: inner\r\n${inner}`))
    expect(await store(source)).toBe(source.toString().replace(wrap(file), note('deep.pdf', 3000)))
  })

  it('keeps signed and encrypted parts, and still handles what is beside them', async () => {
    const signed = multipart('signed', 'S', multipart('mixed', 'IN', text, attachment('signed.pdf', file)),
      attachment('smime.p7s', other, 'application/pkcs7-signature'))
    expect(await store(message(signed))).toBe(message(signed).toString())
    const encrypted = multipart('encrypted', 'E', 'Content-Type: application/pgp-encrypted\r\n\r\nVersion: 1',
      attachment('encrypted.asc', file, 'application/octet-stream'))
    expect(await store(message(encrypted))).toBe(message(encrypted).toString())

    const listed = message(multipart('mixed', 'B', signed, attachment('footer.pdf', randomBytes(900))))
    const stored = await store(listed)
    expect(stored).toContain(wrap(file))
    expect(stored).toContain(wrap(other))
    expect(stored).toContain(note('footer.pdf', 900))
  })

  it('stores a message with an unclear structure unchanged', async () => {
    const good = message(multipart('mixed', 'B', text, attachment('a.pdf', file))).toString()
    const broken = [
      good.replace('--B--', ''), // never closed
      good.replace('; boundary="B"', ''),
      good.replace('boundary="B"', 'boundary*0="B"'),
      good.replace('boundary="B"', 'boundary="C"'),
      good.replace('Content-Transfer-Encoding: base64', 'Content-Transfer-Encoding: base64\r\nContent-Transfer-Encoding: 7bit')
    ]
    for (const source of broken) expect(await store(Buffer.from(source))).toBe(source)
  })

  it('does not change a message that is one attachment', async () => {
    const source = message(attachment('a.pdf', file))
    expect(await store(source)).toBe(source.toString())
  })

  it('keeps a body that holds more than the file', async () => {
    const footer = message(multipart('mixed', 'B', text, `${attachment('a.pdf', file)}\r\n-- \r\nlist footer`))
    expect(await store(footer)).toBe(footer.toString())
    const short = message(multipart('mixed', 'B', text, attachment('a.pdf', file)))
    expect(await buildStoredSource(short, [{ path: 'files/a.pdf', mimeType: 'application/pdf', content: file.subarray(0, 2999) }]))
      .toBe(short.toString())
  })

  it('keeps message text that equals a saved text file', async () => {
    const long = 'the same words again and again '.repeat(10).trimEnd()
    const source = message(multipart('mixed', 'B', `Content-Type: text/plain\r\n\r\n${long}`, attachment('t.txt', long, 'text/plain')))
    expect(await store(source)).toBe(source.toString().replace(wrap(long), note('t.txt', long.length, 'text/plain')))
  })

  it('keeps the bytes of a part in another character set as before', async () => {
    const source = message(multipart('mixed', 'B',
      'Content-Type: text/plain; charset=iso-8859-1\r\nContent-Transfer-Encoding: 8bit\r\n\r\ncaf\xe9', attachment('a.pdf', file)))
    expect(await store(source)).toBe(source.toString('utf-8').replace(wrap(file), note('a.pdf', 3000)))
  })

  it('handles empty parts, bare line feeds and nested boundaries that share a prefix', async () => {
    const empty = 'Content-Type: text/plain\r\n'
    const source = message(multipart('mixed', 'B', empty, attachment('none.pdf', ''),
      multipart('mixed', 'B-1', text, attachment('a.pdf', file)), attachment('b.pdf', other)))
    const expected = (from: string) => from
      .replace(wrap(file).replaceAll('\r\n', from.includes('\r') ? '\r\n' : '\n'), note('a.pdf', 3000))
      .replace(wrap(other).replaceAll('\r\n', from.includes('\r') ? '\r\n' : '\n'), note('b.pdf', 2000))
    expect(await store(source)).toBe(expected(source.toString()))
    const bare = source.toString().replaceAll('\r\n', '\n')
    expect(await store(Buffer.from(bare))).toBe(expected(bare))
  })

  it('compares a large attachment to its last byte', async () => {
    const large = randomBytes(2_500_001)
    const source = message(multipart('mixed', 'B', text, attachment('a.pdf', large)))
    expect(await store(source)).toBe(source.toString().replace(wrap(large), note('a.pdf', large.length)))
    const changed = Buffer.from(large)
    changed[changed.length - 1] ^= 1
    expect(await buildStoredSource(source, [{ path: 'files/a.pdf', mimeType: 'application/pdf', content: changed }]) === source.toString()).toBe(true)
  })

  it('keeps line breaks in a file name out of the note', async () => {
    const source = message(multipart('mixed', 'B', text, attachment('a.pdf', file)))
    const stored = await buildStoredSource(source, [{ path: 'files/a\r\n--B--\r\n.pdf', mimeType: 'application/pdf', content: file }])
    expect(stored).toContain('Saved as "files/a  --B--  .pdf"')
  })
})
