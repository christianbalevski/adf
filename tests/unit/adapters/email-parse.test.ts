import { describe, expect, it, vi } from 'vitest'
import { convert } from 'html-to-text'

import { boundHtml, parseEmail, UnreadableMail } from '../../../src/main/adapters/email/email-parse'

const HEAD = 'From: a@example.com\r\nTo: user@example.com\r\nMIME-Version: 1.0\r\n'
const html = (body: string) => Buffer.from(`${HEAD}Content-Type: text/html; charset=utf-8\r\n\r\n${body}`)

/** The text the adapter stores. */
async function textOf(source: Buffer): Promise<string> {
  const mail = await parseEmail(source)
  return mail.text || (mail.html ? convert(boundHtml(mail.html), { wordwrap: false }) : '')
}

const alternative = (body: string) => Buffer.from(
  `${HEAD}Content-Type: multipart/alternative; boundary=b\r\n\r\n--b\r\nContent-Type: text/html\r\n\r\n${body}\r\n--b--\r\n`)

describe('email HTML bounds', () => {
  // Each took between 1 and 10 seconds unbounded.
  const costly: Array<[string, string]> = [
    ['nested lists', '<ul><li>x'.repeat(400) + '<li>y'.repeat(10_000)],
    ['nested headings', '<h1>'.repeat(900) + 'ab '.repeat(20_000)],
    ['images in one word', 'end'+ '<img src=x>'.repeat(90_000)],
    ['unmatched end tags', 'end' + '<b>'.repeat(15_000) + '</i>'.repeat(60_000)],
    ['lists closed inside a textarea', '<ul><li>x<textarea></ul></textarea>'.repeat(400) + '<li>y'.repeat(10_000)]
  ]
  it.each(costly)('keeps the text of %s and stays fast', async (_name, body) => {
    for (const source of [html(body), alternative(body)]) {
      const start = performance.now()
      const text = await textOf(source)
      expect(performance.now() - start).toBeLessThan(900)
      expect(text.length).toBeGreaterThan(0)
      expect(text.length).toBeLessThan(200_000)
    }
  })

  it('keeps the text of elements nested too deep to convert', async () => {
    expect(await textOf(alternative('<b>'.repeat(40_000) + 'a &amp; b < c<br>d'))).toBe('a & b < c\nd')
  })

  it('leaves markup, scripts and comments out of the bare text', async () => {
    const body = `${'<b>'.repeat(2000)}<style>.x{}</style><!-- <p>no</p> --><p>one</p><script>no()</script><p>two</p>`
    expect(await textOf(html(body))).toBe('one\ntwo')
  })

  it('converts a large newsletter as usual', async () => {
    const row = '<tr><td><p>Hello <a href="https://example.com/x">link</a> some words</p></td></tr>\n'
    const body = `<html><head><style>.a{b:c}</style></head><body><table>${row.repeat(8000)}</table></body></html>`
    expect(boundHtml(body)).toBe(body)
    const text = await textOf(html(body))
    expect(text.split('Hello link [https://example.com/x] some words')).toHaveLength(8001)
  })

  it('delivers text and a large attachment', async () => {
    const data = Buffer.alloc(6 * 1024 * 1024, 7)
    const source = Buffer.from(
      `${HEAD}Content-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nhi\r\n` +
      '--b\r\nContent-Type: application/pdf; name=a.pdf\r\nContent-Disposition: attachment\r\n' +
      `Content-Transfer-Encoding: base64\r\n\r\n${data.toString('base64').replace(/(.{76})/g, '$1\r\n')}\r\n--b--\r\n`)
    const mail = await parseEmail(source)
    expect(mail.text?.trim()).toBe('hi')
    expect(mail.attachments[0].content.equals(data)).toBe(true)
  })

  it('accepts thousands of recipients', async () => {
    const to = Array.from({ length: 5000 }, (_, i) => `Person ${i} <person${i}@example.com>`).join(',\r\n ')
    const mail = await parseEmail(Buffer.from(`From: a@example.com\r\nTo: ${to}\r\n\r\nhi`))
    expect([mail.to].flat()[0]!.value).toHaveLength(5000)
  })
})

describe('UnreadableMail', () => {
  const mailbox = { uidValidity: 1n }
  const oversized = Buffer.from(`From: a@example.com\r\n${'X-A: b\r\n'.repeat(80_000)}\r\nhi`)

  it('gives up on a message after three failed parses, and only on that one', async () => {
    const unreadable = new UnreadableMail()
    const log = vi.fn()
    for (let i = 0; i < 3; i++) {
      expect(unreadable.has(mailbox, 7)).toBe(false)
      await expect(unreadable.parse(mailbox, 7, oversized, log)).rejects.toThrow()
    }
    expect(unreadable.has(mailbox, 7)).toBe(true)
    expect(unreadable.has(mailbox, 8)).toBe(false)
    expect(unreadable.has({ uidValidity: 2n }, 7)).toBe(false)
    expect(log).toHaveBeenCalledTimes(1)
    expect(log).toHaveBeenCalledWith('warn', expect.stringContaining('UID 7'))
  })
})
