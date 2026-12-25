import { describe, expect, it } from 'vitest'
import { simpleParser } from 'mailparser'

import { envelopeRefused, judgeSender, smtpNeedsTls } from '../../../src/main/adapters/email/email-policy'

const gmail = { address: 'agent@gmail.com', imap: { host: 'imap.gmail.com' } }
const icloud = { address: 'agent@icloud.com', imap: { host: 'imap.mail.me.com' } }
const outlook = { address: 'agent@example.org', imap: { host: 'outlook.office365.com' } }
const selfHosted = { address: 'agent@example.org', imap: { host: 'mail.example.org' } }
const policy = { dm: 'allowlist', allow_from: ['alice@example.com'] }

async function verdict(
  headers: string[], account = gmail, from = 'From: Alice <alice@example.com>', usedPolicy: typeof policy = policy
) {
  const mail = await simpleParser(Buffer.from([...headers, from, '', 'hi'].join('\r\n')))
  return judgeSender(mail.from!.value[0].address!, mail, usedPolicy, account)
}

const refused = (reason: string) => ({ refused: expect.stringContaining(reason) })

const AR = 'Authentication-Results: '
const googleFail = `${AR}mx.google.com;\r\n dkim=pass header.i=@attacker.example header.s=s1;\r\n spf=pass (google.com: domain of x@attacker.example designates 192.0.2.1) smtp.mailfrom=x@attacker.example;\r\n dmarc=fail (p=NONE sp=NONE dis=NONE) header.from=example.com`
const googlePass = `${AR}mx.google.com; dkim=pass header.i=@example.com; spf=pass smtp.mailfrom=alice@example.com; dmarc=pass (p=REJECT) header.from=example.com`

describe('allow-listed email senders', () => {
  it('refuses a sender the receiving provider reports as a DMARC failure', async () => {
    expect(await verdict([googleFail])).toEqual(refused('DMARC failed'))
  })

  it.each([
    ['iCloud, one header per method', icloud, [
      `${AR}bimi.icloud.com; bimi=skipped`, `${AR}dmarc.icloud.com; dmarc=fail header.from=example.com`,
      `${AR}spf.icloud.com; spf=pass smtp.mailfrom=x@attacker.example`]],
    ['Microsoft, no server name', outlook, [
      `${AR}spf=pass (sender IP is 192.0.2.1) smtp.mailfrom=attacker.example; dkim=none (message not signed) header.d=none;dmarc=fail action=none header.from=example.com;compauth=fail reason=001`]],
    ['self-hosted', selfHosted, [`${AR}mail.example.org; dmarc=fail header.from=example.com`]],
    ['SPF and DKIM both failed, no DMARC record', selfHosted, [
      `${AR}mail.example.org; dkim=fail header.d=example.com; spf=fail smtp.mailfrom=bounce@mail.example.com; dmarc=none`]],
    ['a DMARC pass for another domain', gmail, [`${AR}mx.google.com; dmarc=pass header.from=example.net`]],
    ['SPF and DKIM both failed, whatever DMARC says', selfHosted, [
      `${AR}mail.example.org; dkim=fail header.d=example.com; spf=fail smtp.mailfrom=example.com; dmarc=temperror header.from=example.com`]],
    ['iCloud, with the sender\'s own headers below the received ones', icloud, [
      `${AR}dkim-verifier.icloud.com; dkim=fail header.d=example.com`, `${AR}spf.icloud.com; spf=fail smtp.mailfrom=example.com`,
      `${AR}x.icloud.com; dmarc=pass header.from=example.com; spf=pass smtp.mailfrom=example.com; dkim=pass header.d=example.com`]]
  ])('refuses: %s', async (_name, account, headers) => {
    expect(await verdict(headers, account)).toEqual(refused(''))
  })

  it('compares registrable domains, not name endings', async () => {
    const both = (domain: string) => [`${AR}mail.example.org; dkim=fail header.d=${domain}; spf=fail smtp.mailfrom=${domain}`]
    const from = (address: string) => ['From: ' + address, { dm: 'allowlist', allow_from: [address] }] as const
    expect(await verdict(both('mailer.example.com'), selfHosted, ...from('alice@news.example.com'))).toEqual(refused('SPF and DKIM'))
    expect(await verdict(both('b.co.uk'), selfHosted, ...from('alice@a.co.uk'))).toBe('admitted')
    expect(await verdict([`${AR}mail.example.org; dmarc=pass header.from=b.co.uk`], selfHosted, ...from('alice@a.co.uk'))).toEqual(refused('another domain'))
    expect(await verdict([`${AR}mail.example.org; dmarc=pass header.from=xn--bcher-kva.example`], selfHosted, ...from('alice@bücher.example'))).toBe('admitted')
  })

  it.each([
    ['two addresses', 'From: alice@example.com, x@attacker.example'],
    ['the same address twice', 'From: alice@example.com, alice@example.com'],
    ['two headers', 'From: alice@example.com\r\nFrom: alice@example.com']
  ])('refuses more than one From address: %s', async (_name, from) => {
    expect(await verdict([googlePass], gmail, from)).toEqual(refused('more than one From address'))
  })

  it('admits no message with another From address beside a listed one', async () => {
    for (const from of [
      'From: x@attacker.example, alice@example.com', 'From: x@attacker.example\r\nFrom: alice@example.com',
      'From: alice@example.com\r\nFrom: x@attacker.example'
    ]) expect(await verdict([googlePass], gmail, from)).not.toBe('admitted')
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
    expect(await verdict(headers, account)).toBe('admitted')
  })

  it('does not take a pass the sender wrote below the receiving server\'s header', async () => {
    expect(await verdict([googleFail, googlePass])).toEqual(refused('DMARC failed'))
  })

  it('compares the domain without case and the mailbox name with case', async () => {
    expect(await verdict([], gmail, 'From: alice@EXAMPLE.com')).toBe('admitted')
    expect(await verdict([], gmail, 'From: Alice@example.com')).toBe('ignored')
  })

  it('refuses an address that only matches after decoding', async () => {
    expect(await verdict([], gmail, 'From: Alice <alice@xn--example-.com>')).toEqual(refused('invalid way'))
    expect(await verdict([], gmail, 'From: "alice@example.com" <alice@xn--example-.com>')).toEqual(refused('invalid way'))
    expect(await verdict([], gmail, 'From: Alice <=?utf-8?B?YWxpY2VAZXhhbXBsZS5jb20=?=>')).toBe('ignored')
  })

  it('admits encoded names and international domains', async () => {
    expect(await verdict([], gmail, 'From: =?utf-8?Q?Al=C3=ADce?= <alice@example.com>')).toBe('admitted')
    const intl = { dm: 'allowlist', allow_from: ['alice@bücher.example'] }
    expect(await verdict([], gmail, 'From: <alice@xn--bcher-kva.example>', intl)).toBe('admitted')
    const encoded = { dm: 'allowlist', allow_from: ['alice@XN--bcher-kva.example'] }
    expect(await verdict([], gmail, 'From: <alice@xn--bcher-kva.example>', encoded)).toBe('admitted')
    expect(await verdict([], gmail, 'From: <alice@bücher.example>', encoded)).toBe('admitted')
    expect(await verdict([], gmail, 'From: <alice@bucher.example>', encoded)).toBe('ignored')
    expect(await verdict([], gmail, 'From: <alice@example.com>', { dm: 'allowlist', allow_from: ['alice@xn--example-.com'] })).toBe('ignored')
  })

  it('leaves the other policies alone', async () => {
    const mail = await simpleParser(Buffer.from(`${googleFail}\r\nFrom: alice@example.com\r\n\r\nhi`))
    expect(judgeSender('alice@example.com', mail, {}, gmail)).toBe('admitted')
    expect(judgeSender('alice@example.com', mail, { dm: 'none' }, gmail)).toBe('ignored')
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
