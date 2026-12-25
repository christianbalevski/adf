import { domainToASCII, domainToUnicode } from 'node:url'
import type { MessageEnvelopeObject } from 'imapflow'
import type { ParsedMail } from 'mailparser'
import { getDomain } from 'tldts'
import { isBlockedIpAddress, isLoopbackHostname } from '../../utils/ssrf-guard'

interface EmailPolicy {
  dm?: string
  allow_from?: string[]
}

export interface EmailAccount {
  address: string
  imap: { host: string }
}

// ---------------------------------------------------------------------------
// SMTP encryption
// ---------------------------------------------------------------------------

/** Names that only a local network resolves. */
const LOCAL_NAME = /^[^.]+$|\.(?:local|lan|home|internal|intranet|localdomain|home\.arpa)$/i

/**
 * True when the login may only be sent over TLS. A host named by a private
 * address or a local-only name may lack TLS. A public name that resolves to a
 * private address does not count: the lookup's answer is not trustworthy.
 */
export function smtpNeedsTls(host: string | undefined): boolean {
  if (!host) return false // nodemailer connects to localhost
  const name = host.trim().replace(/\.$/, '')
  if (isBlockedIpAddress(name) || isLoopbackHostname(name)) return false
  return name.includes(':') || !LOCAL_NAME.test(name)
}

// ---------------------------------------------------------------------------
// Sender policy
// ---------------------------------------------------------------------------

/**
 * Lowercase the domain, which is case-insensitive (the local part may not be),
 * and decode punycode, as the mail parser does. Only what encodes to the same
 * domain again: some Node versions decode a label that no valid name has.
 */
function normalizeAddress(address: string): string {
  const at = address.lastIndexOf('@') + 1
  const domain = address.slice(at).replace(/[A-Z]/g, c => c.toLowerCase())
  const decoded = /(?:^|\.)xn--/.test(domain) ? domainToUnicode(domain) : domain
  return address.slice(0, at) + (domainToASCII(decoded) === domain ? decoded : domain)
}

function isAllowed(address: string, policy: EmailPolicy): boolean {
  const sender = normalizeAddress(address)
  return (policy.allow_from ?? []).some(entry => normalizeAddress(String(entry)) === sender)
}

/** A plain address the server and mailparser cannot read differently. */
const PLAIN_ADDRESS = /^[\w.!#$%&'*+/=?^`{|}~-]+@[a-z0-9.-]+$/i

/** True when the envelope alone shows that the policy refuses the message. */
export function envelopeRefused(envelope: MessageEnvelopeObject | undefined, policy: EmailPolicy): boolean {
  if (policy.dm === 'none') return true
  if (policy.dm !== 'allowlist') return false
  const from = envelope?.from ?? []
  return from.length > 0 && from.every(({ address }) =>
    !!address && PLAIN_ADDRESS.test(address) && !/=\?|xn--/i.test(address) && !isAllowed(address, policy))
}

/**
 * What the policy does with a message from `sender`, the first From address.
 * 'ignored' is mail the owner did not ask for. 'refused' is mail that names an
 * allow-listed sender but may not be from there, which the owner should know.
 */
export type SenderVerdict = 'admitted' | 'ignored' | { refused: string }

export function judgeSender(
  sender: string,
  mail: Pick<ParsedMail, 'headerLines' | 'from'>,
  policy: EmailPolicy,
  account: EmailAccount
): SenderVerdict {
  const dm = policy.dm ?? 'all'
  if (dm === 'none') return 'ignored'
  if (dm !== 'allowlist') return 'admitted'
  if (!isAllowed(sender, policy)) return 'ignored'

  const domain = sender.slice(sender.lastIndexOf('@') + 1)
  const reason = mail.headerLines.filter(({ key }) => key === 'from').length !== 1 || mail.from?.value.length !== 1
    ? 'it names more than one From address'
    : isDisguised(domain, mail.headerLines)
      ? 'the From header encodes the address in an invalid way'
      : failedAuthentication(domain, mail.headerLines, account)
  return reason ? { refused: reason } : 'admitted'
}

/** A punycode label that ends in a hyphen is invalid, but decodes to plain ASCII. */
const ASCII_PUNYCODE = /(?:^|\.)xn--(?:[^.]*-)?(?:\.|$)/

/** True when the From header spells the address so that only decoding produces `domain`. */
function isDisguised(domain: string, headerLines: ParsedMail['headerLines']): boolean {
  const line = headerLines.find(({ key }) => key === 'from')?.line.toLowerCase() ?? ''
  if ((line.match(/@[^\s<>@,;"]+/g) ?? []).some(at => ASCII_PUNYCODE.test(at.slice(1)))) return true
  // RFC 2047 allows encoded words in the display name only.
  const from = stripFreeText(line)
  return /<[^<>]*=\?/.test(from)
    || (!from.includes('<') && from.includes('=?') && !from.includes(`@${domain.toLowerCase()}`))
}

// ---------------------------------------------------------------------------
// Authentication-Results (RFC 8601)
// ---------------------------------------------------------------------------

/** Names the providers' own servers use in the headers they add, by IMAP host. */
const PROVIDER_AUTHSERV: Array<{ imap: RegExp; names: string[]; oneHeaderPerMethod?: boolean; omitsName?: boolean }> = [
  { imap: /(?:^|\.)(?:gmail|google|googlemail)\.com$/, names: ['google.com'] },
  { imap: /(?:^|\.)me\.com$/, names: ['icloud.com'], oneHeaderPerMethod: true },
  { imap: /(?:^|\.)(?:office365|outlook|office)\.com$/, names: ['outlook.com'], omitsName: true },
  { imap: /(?:^|\.)fastmail\.(?:com|fm)$/, names: ['messagingengine.com', 'fastmail.com'] },
  { imap: /(?:^|\.)(?:yahoo|aol)\.com$/, names: ['yahoo.com', 'aol.com'] }
]

const within = (name: string, parent: string) => name === parent || name.endsWith(`.${parent}`)

/** The registrable domain, e.g. example.co.uk for mail.example.co.uk. */
function organization(domain: string): string {
  const ascii = domainToASCII(domain) || domain.toLowerCase()
  return getDomain(ascii, { allowPrivateDomains: true }) ?? ascii
}

/** Relaxed alignment (RFC 7489, 3.1): both belong to one registrable domain. */
const aligned = (a: string, b: string) => organization(a) === organization(b)

interface AuthResult {
  method: string
  result: string
  /** Domains the result is about, e.g. of smtp.mailfrom or header.d. */
  domains: string[]
}

/** Drop comments and quoted strings, which can hold text from the sender. */
function stripFreeText(value: string): string {
  let out = ''
  let comment = 0
  let quoted = false
  for (let i = 0; i < value.length; i++) {
    const c = value[i]
    if (c === '\\' && (quoted || comment > 0)) i++
    else if (quoted) quoted = c !== '"'
    else if (c === '(') comment++
    else if (c === ')' && comment > 0) comment--
    else if (comment > 0) continue
    else if (c === '"') quoted = true
    else out += c
  }
  return out
}

function parseAuthResults(line: string): { name: string; results: AuthResult[] } {
  const segments = stripFreeText(line.slice(line.indexOf(':') + 1)).toLowerCase().split(';').map(s => s.trim())
  // Microsoft leaves the server name out, so the first segment is a result.
  const name = segments[0].includes('=') ? '' : (segments.shift() ?? '').split(/\s/)[0]
  const results: AuthResult[] = []
  for (const segment of segments) {
    const words = segment.replace(/\s*=\s*/g, '=').split(/\s+/)
    const [method, result] = words[0].split('=')
    if (!result) continue
    const domains = words.slice(1).flatMap(word => {
      const value = /^(?:smtp\.(?:mailfrom|helo)|header\.(?:d|i|from))=(.+)$/.exec(word)?.[1]
      return value ? [value.slice(value.lastIndexOf('@') + 1).replace(/\.$/, '')] : []
    })
    results.push({ method: method.split('/')[0], result, domains })
  }
  return { name, results }
}

/**
 * The results the receiving server added. Each server adds its header above
 * the ones already there, so only the topmost counts, and only under a name
 * that fits the account. The sender can write everything below it. Where a
 * server adds one header per method, the topmost of each method counts.
 */
function receivedResults(headerLines: ParsedMail['headerLines'], account: EmailAccount): AuthResult[] {
  const host = (account.imap.host || 'localhost').toLowerCase()
  const provider = PROVIDER_AUTHSERV.find(({ imap }) => imap.test(host))
  const labels = host.split('.')
  const names = provider?.names ?? [
    host,
    ...(labels.length > 2 ? [labels.slice(1).join('.')] : []),
    account.address.slice(account.address.lastIndexOf('@') + 1).toLowerCase()
  ]

  const first = headerLines.findIndex(({ key }) => key === 'authentication-results')
  const results: AuthResult[] = []
  const seen = new Set<string>()
  for (let i = first; i >= 0 && headerLines[i]?.key === 'authentication-results'; i++) {
    const header = parseAuthResults(headerLines[i].line)
    const fits = header.name ? names.some(name => within(header.name, name)) : provider?.omitsName
    if (!fits || seen.has(header.name)) break
    seen.add(header.name)
    const known = new Set(results.map(({ method }) => method))
    results.push(...header.results.filter(({ method }) => !known.has(method)))
    if (!provider?.oneHeaderPerMethod) break
  }
  return results
}

/**
 * Why the receiving server considers the From domain forged, or null. Only
 * failures decide: a pass, or no result at all, never outweighs one.
 */
function failedAuthentication(
  fromDomain: string, headerLines: ParsedMail['headerLines'], account: EmailAccount
): string | null {
  const results = receivedResults(headerLines, account)
  const dmarc = results.filter(({ method, result }) => method === 'dmarc' && result !== 'none')
  if (dmarc.some(({ result }) => result === 'fail')) return 'DMARC failed'
  if (dmarc.some(({ domains }) => domains.some(d => !aligned(d, fromDomain)))) return 'the DMARC result is about another domain'

  const failed = (method: string) => {
    const own = results.filter(r => r.method === method && r.domains.some(d => aligned(d, fromDomain)))
    return own.length > 0 && own.every(({ result }) => result === 'fail')
  }
  return failed('spf') && failed('dkim') ? 'SPF and DKIM both failed' : null
}
