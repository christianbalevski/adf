import { describe, expect, it, vi } from 'vitest'
import { simpleParser } from 'mailparser'

import { envelopeRefused, senderAdmitted, smtpNeedsTls } from '../../../src/main/adapters/email/email-policy'

const gmail = { address: 'agent@gmail.com', imap: { host: 'imap.gmail.com' } }
const icloud = { address: 'agent@icloud.com', imap: { host: 'imap.mail.me.com' } }
const outlook = { address: 'agent@example.org', imap: { host: 'outlook.office365.com' } }
const selfHosted = { address: 'agent@example.org', imap: { host: 'mail.example.org' } }
const policy = { dm: 'allowlist', allow_from: ['alice@example.com'] }

async function admitted(
  headers: string[], account = gmail, from = 'From: Alice <alice@example.com>', usedPolicy: typeof policy = policy
) {
  const mail = await simpleParser(Buffer.from([...headers, from, '', 'hi'].join('\r\n')))
  const log = vi.fn()
  const result = senderAdmitted(mail.from!.value[0].address!, mail, usedPolicy, account, log)
  return { result, log }
}

const AR = 'Authentication-Results: '
const googleFail = `${AR}mx.google.com;\r\n dkim=pass header.i=@attacker.example header.s=s1;\r\n spf=pass (google.com: domain of x@attacker.example designates 192.0.2.1) smtp.mailfrom=x@attacker.example;\r\n dmarc=fail (p=NONE sp=NONE dis=NONE) header.from=example.com`
const googlePass = `${AR}mx.google.com; dkim=pass header.i=@example.com; spf=pass smtp.mailfrom=alice@example.com; dmarc=pass (p=REJECT) header.from=example.com`

describe('allow-listed email senders', () => {
  it('refuses and logs a sender the receiving provider reports as a DMARC failure', async () => {
    const { result, log } = await admitted([googleFail])
    expect(result).toBe(false)
    expect(log).toHaveBeenCalledWith('warn', expect.stringContaining('alice@example.com: DMARC failed'))
  })

  it.each([
    ['iCloud, one header per method', icloud, [
      `${AR}bimi.icloud.com; bimi=skipped`, `${AR}dmarc.icloud.com; dmarc=fail header.from=example.com`,
      `${AR}spf.icloud.com; spf=pass smtp.mailfrom=x@attacker.example`]],
    ['Microsoft, no server name', outlook, [
      `${AR}spf=pass (sender IP is 192.0.2.1) smtp.mailfrom=attacker.example; dkim=none (message not signed) header.d=none;dmarc=fail action=none header.from=example.com;compauth=fail reason=001`]],
    ['self-hosted', selfHosted, [`${AR}mail.example.org; dmarc=fail header.from=example.com`]],
    ['SPF and DKIM both failed, no DMARC record', selfHosted, [
      `${AR}mail.example.org; dkim=fail header.d=example.com; spf=fail smtp.mailfrom=bounce@mail.example.com; dmarc=none`]]
  ])('refuses: %s', async (_name, account, headers) => {
    expect((await admitted(headers, account)).result).toBe(false)
  })

  it.each([
    ['a pass', gmail, [googlePass]],
    ['no header at all', gmail, []],
    ['a header from another server', gmail, [`${AR}mx.attacker.example; dmarc=fail header.from=example.com`]],
    ['a failure below the receiving server\'s pass', gmail, [googlePass, googleFail]],
    ['an unclear result', gmail, [`${AR}mx.google.com; dmarc=temperror header.from=example.com`]],
    ['a failure quoted in a comment', gmail, [`${AR}mx.google.com; spf=pass (x; dmarc=fail header.from=example.com) smtp.mailfrom=alice@example.com`]],
    ['only SPF failed', selfHosted, [`${AR}mail.example.org; spf=fail smtp.mailfrom=example.com; dkim=pass header.d=example.com`]],
    ['SPF and DKIM failed for another domain', selfHosted, [`${AR}mail.example.org; spf=fail smtp.mailfrom=list.example.net; dkim=fail header.d=example.net`]],
    ['a malformed header', gmail, [`${AR}mx.google.com; (((`]]
  ])('admits: %s', async (_name, account, headers) => {
    expect((await admitted(headers, account)).result).toBe(true)
  })

  it('does not take a pass the sender wrote below the receiving server\'s header', async () => {
    expect((await admitted([googleFail, googlePass])).result).toBe(false)
  })

  it('compares the domain without case and the mailbox name with case', async () => {
    expect((await admitted([], gmail, 'From: alice@EXAMPLE.com')).result).toBe(true)
    expect((await admitted([], gmail, 'From: Alice@example.com')).result).toBe(false)
  })

  it('refuses an address that only matches after decoding', async () => {
    expect((await admitted([], gmail, 'From: Alice <alice@xn--example-.com>')).result).toBe(false)
    expect((await admitted([], gmail, 'From: "alice@example.com" <alice@xn--example-.com>')).result).toBe(false)
    expect((await admitted([], gmail, 'From: Alice <=?utf-8?B?YWxpY2VAZXhhbXBsZS5jb20=?=>')).result).toBe(false)
  })

  it('admits encoded names and international domains', async () => {
    expect((await admitted([], gmail, 'From: =?utf-8?Q?Al=C3=ADce?= <alice@example.com>')).result).toBe(true)
    const intl = { dm: 'allowlist', allow_from: ['alice@bücher.example'] }
    expect((await admitted([], gmail, 'From: <alice@xn--bcher-kva.example>', intl)).result).toBe(true)
  })

  it('leaves the other policies alone', async () => {
    const mail = await simpleParser(Buffer.from(`${googleFail}\r\nFrom: alice@example.com\r\n\r\nhi`))
    expect(senderAdmitted('alice@example.com', mail, {}, gmail, vi.fn())).toBe(true)
    expect(senderAdmitted('alice@example.com', mail, { dm: 'none' }, gmail, vi.fn())).toBe(false)
  })
})

describe('envelope check', () => {
  const from = (...addresses: string[]) => ({ from: addresses.map(address => ({ name: '', address })) }) as never

  it('refuses a plain address that is not listed, and everything under "none"', () => {
    expect(envelopeRefused(from('x@attacker.example'), policy)).toBe(true)
    expect(envelopeRefused(undefined, { dm: 'none' })).toBe(true)
  })

  it('leaves the decision to the parsed message when it is not certain', () => {
    expect(envelopeRefused(from('alice@Example.com'), policy)).toBe(false)
    expect(envelopeRefused(undefined, policy)).toBe(false)
    expect(envelopeRefused(from(), policy)).toBe(false)
    expect(envelopeRefused(from('alice@xn--bcher-kva.example'), policy)).toBe(false)
    expect(envelopeRefused(from('x@attacker.example', 'alice@example.com'), policy)).toBe(false)
    expect(envelopeRefused(from('x@attacker.example'), {})).toBe(false)
  })
})

describe('smtpNeedsTls', () => {
  it.each(['smtp.example.com', 'smtp.mail.me.com', '192.0.2.10', '2001:db8::1', 'mail.local.example.com'])(
    'requires TLS for %s', host => expect(smtpNeedsTls(host)).toBe(true))
  it.each(['localhost', '127.0.0.1', '::1', '10.0.0.5', '192.168.1.5', 'fd00::5', 'mailserver', 'mail.lan', 'mail.home.arpa'])(
    'does not require it for %s', host => expect(smtpNeedsTls(host)).toBe(false))
})
