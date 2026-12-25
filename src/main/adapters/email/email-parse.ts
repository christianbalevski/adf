import { MailParser, simpleParser, type ParsedMail } from 'mailparser'
import { Parser } from 'htmlparser2'

/** Header block of one MIME part. Large providers refuse more than this. */
const MAX_HEADER_BYTES = 512 * 1024
/** Work the text conversion of one message may take, in the units of htmlCost. */
const MAX_HTML_COST = 1_000_000
/** Deepest element nesting converted. */
const MAX_HTML_DEPTH = 1000
/** Failed attempts after which a message is left alone. */
const MAX_PARSE_ATTEMPTS = 3

/** Elements whose content html-to-text processes once more per nesting level. */
const NESTING_TAGS = new Set(['ul', 'ol', 'li', 'blockquote', 'a', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'])
/** Elements that end a word in the converted text. */
const BLOCK_TAGS = new Set([
  'p', 'div', 'br', 'hr', 'table', 'ul', 'ol', 'blockquote', 'pre', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'article', 'aside', 'footer', 'form', 'header', 'main', 'nav', 'section'
])
/** End tags times nesting depth. Each end tag is looked up in the list of open elements. */
const MAX_LOOKUPS = 20_000_000
/** Elements that start a new line when the markup is dropped. */
const LINE_TAGS = /^\/?(?:p|div|br|hr|tr|li|ul|ol|table|blockquote|h[1-6])$/i

/**
 * Estimate the work of converting `html` to text: every tag and every eight
 * characters of text count once per nesting level around them, plus the length
 * of the word so far, which is copied for each piece added to it. Infinity
 * when the estimate passes `limit` or the elements nest too deep.
 */
function htmlCost(html: string, limit: number): number {
  let cost = 0
  let depth = 0
  let nesting = 0
  let word = 0
  const maxDepth = Math.min(MAX_HTML_DEPTH, MAX_LOOKUPS / (html.split('</').length - 1))
  let countCloses = true
  const spend = (work: number) => {
    cost += work * (1 + nesting) + word / 1000
    if (cost <= limit && depth <= maxDepth) return
    cost = Infinity
    parser.pause()
  }
  const parser = new Parser({
    onopentagname(name) {
      // mailparser brings a newer htmlparser2 that reads the content of these
      // as text. Ignoring end tags from here on can only raise the estimate.
      if (name === 'textarea' || name === 'xmp') countCloses = false
      depth++
      if (NESTING_TAGS.has(name)) nesting++
      if (BLOCK_TAGS.has(name)) word = 0
      spend(1)
    },
    onattribute(name, value) {
      // Links and images appear in the text as their address.
      if (name === 'href' || name === 'src' || name === 'alt') word += value.length + 2
    },
    onclosetag(name) {
      if (BLOCK_TAGS.has(name)) word = 0
      if (!countCloses) return
      depth--
      if (NESTING_TAGS.has(name)) nesting--
    },
    ontext(text) {
      const space = text.search(/\s\S*$/)
      word = space < 0 ? word + text.length : text.length - space - 1
      spend(1 + text.length / 8)
    }
  })
  parser.end(html)
  return cost
}

/** The text of `html` as one preformatted block. Linear in the input, however it is nested. */
function flattenHtml(html: string): string {
  const out: string[] = []
  let lower: string | undefined
  let pos = 0
  while (pos < html.length) {
    const open = html.indexOf('<', pos)
    if (open < 0) break
    out.push(html.slice(pos, open))
    if (!/[a-z/!?]/i.test(html.charAt(open + 1))) {
      out.push('&lt;')
      pos = open + 1
      continue
    }
    const comment = html.startsWith('<!--', open)
    const end = html.indexOf(comment ? '-->' : '>', open)
    if (end < 0) { pos = html.length; break }
    pos = end + (comment ? 3 : 1)
    if (comment) continue

    const name = /^\/?[a-z][a-z0-9]*/i.exec(html.slice(open + 1, open + 16))?.[0] ?? ''
    if (LINE_TAGS.test(name)) out.push('\n')
    if (/^(?:script|style)$/i.test(name)) {
      lower ??= html.toLowerCase()
      const close = lower.indexOf(`</${name.toLowerCase()}`, pos)
      pos = close < 0 ? html.length : close
    }
  }
  out.push(html.slice(pos))
  const lines = out.join('').split('\n').map(line => line.trim()).filter(Boolean)
  return `<pre>${lines.join('\n')}</pre>`
}

/** `html`, or its bare text when converting it would take too long. */
export function boundHtml(html: string): string {
  return htmlCost(html, MAX_HTML_COST) === Infinity ? flattenHtml(html) : html
}

interface MimeNode {
  contentType?: string | false
  textContent?: string
  children?: MimeNode[]
}

// mailparser converts HTML parts in getTextContent and has no option that
// bounds this work, so the parts pass boundHtml's check first. They share one
// budget per message.
const parserInternals = MailParser.prototype as unknown as {
  getTextContent(this: { tree: MimeNode | false }): unknown
}
const getTextContent = parserInternals.getTextContent
parserInternals.getTextContent = function () {
  let budget = MAX_HTML_COST
  const visit = (node: MimeNode) => {
    if (node.contentType === 'text/html' && node.textContent) {
      const cost = htmlCost(node.textContent, budget)
      if (cost === Infinity) node.textContent = flattenHtml(node.textContent)
      else budget -= cost
    }
    node.children?.forEach(visit)
  }
  if (this.tree) visit(this.tree)
  return getTextContent.call(this)
}

/** Parse a raw email. Options skip results the adapter does not use. */
export function parseEmail(source: Buffer): Promise<ParsedMail> {
  return simpleParser(source, {
    skipTextToHtml: true,
    keepCidLinks: true,
    maxHeadSize: MAX_HEADER_BYTES
  })
}

/**
 * Mail that stays unread in the mailbox and is not fetched again until the
 * adapter restarts: refused, or not parsed in several attempts.
 */
export class SkippedMail {
  private attempts = new Map<string, number>()

  add(mailbox: { uidValidity: bigint } | false, uid: number): void {
    this.attempts.set(this.key(mailbox, uid), MAX_PARSE_ATTEMPTS)
  }

  /** True when `uid` was added or failed too often. */
  has(mailbox: { uidValidity: bigint } | false, uid: number): boolean {
    return (this.attempts.get(this.key(mailbox, uid)) ?? 0) >= MAX_PARSE_ATTEMPTS
  }

  async parse(
    mailbox: { uidValidity: bigint } | false,
    uid: number,
    source: Buffer,
    log: (level: 'warn', message: string) => void
  ): Promise<ParsedMail> {
    try {
      return await parseEmail(source)
    } catch (err) {
      const key = this.key(mailbox, uid)
      const attempts = (this.attempts.get(key) ?? 0) + 1
      this.attempts.set(key, attempts)
      if (attempts === MAX_PARSE_ATTEMPTS) {
        log('warn',
          `Message UID ${uid} could not be parsed after ${attempts} attempts and is skipped until the adapter restarts. ` +
          'It stays unread in the mailbox.'
        )
      }
      throw err
    }
  }

  clear(): void {
    this.attempts.clear()
  }

  private key(mailbox: { uidValidity: bigint } | false, uid: number): string {
    return `${mailbox ? mailbox.uidValidity : ''}:${uid}`
  }
}
