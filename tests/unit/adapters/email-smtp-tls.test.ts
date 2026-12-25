import { createServer, type AddressInfo, type Server } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { AdapterContext } from '../../../src/shared/types/channel-adapter.types'

vi.mock('imapflow', async () => {
  const { EventEmitter } = await import('events')
  return {
    ImapFlow: class extends EventEmitter {
      close() {}
      async connect() {}
      async getMailboxLock() { return { release() {} } }
      async *fetch() {}
      async search() { return [] }
    }
  }
})

// Real nodemailer, but every host name leads to the loopback test server.
vi.mock('nodemailer', async (importOriginal) => {
  const real = (await importOriginal<{ default: typeof import('nodemailer') }>()).default
  return { default: { createTransport: (options: object) => real.createTransport({ ...options, host: '127.0.0.1' }) } }
})

import { EmailAdapter } from '../../../src/main/adapters/email/email-adapter'

let server: Server | undefined
let adapter: EmailAdapter | undefined
afterEach(async () => {
  await adapter?.stop()
  await new Promise(resolve => server ? server.close(resolve) : resolve(undefined))
})

/** An SMTP server without STARTTLS. Returns its port and the commands it received. */
async function plainSmtpServer(): Promise<{ port: number; commands: string[] }> {
  const commands: string[] = []
  server = createServer(socket => {
    socket.on('error', () => {})
    socket.write('220 test\r\n')
    socket.on('data', chunk => {
      for (const line of chunk.toString().split('\r\n').filter(Boolean)) {
        commands.push(line)
        if (/^EHLO/.test(line)) socket.write('250-test\r\n250 AUTH PLAIN\r\n')
        else if (/^AUTH/.test(line)) socket.write('235 ok\r\n')
        else if (/^STARTTLS/.test(line)) socket.write('554 not supported\r\n')
        else socket.write('250 ok\r\n')
      }
    })
  })
  await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve))
  return { port: (server!.address() as AddressInfo).port, commands }
}

async function startWith(host: string, port: number) {
  const logs: string[] = []
  adapter = new EmailAdapter()
  await adapter.start({
    getCredential: (key: string) => (key === 'EMAIL_USERNAME' ? 'user@example.com' : 'hunter2'),
    getConfig: () => ({ enabled: true, config: { idle: false, poll_interval: 1_000_000, smtp: { host, port } } }),
    log: (_level: string, message: string) => { logs.push(message) }
  } as unknown as AdapterContext)
  await vi.waitFor(() => expect(logs.some(line => /^SMTP verif/.test(line))).toBe(true))
  return logs.find(line => /^SMTP verif/.test(line))!
}

describe('SMTP without STARTTLS', () => {
  it('does not log in to a public host and names the cause', async () => {
    const { port, commands } = await plainSmtpServer()
    const result = await startWith('smtp.example.com', port)
    expect(result).toContain('did not offer an encrypted connection')
    expect(result).toMatch(/your own network, turn on TLS on that server, or set the "smtp" host to its private IP address/)
    expect(result).toContain('Setup guide:')
    expect(commands.some(line => /^AUTH/.test(line))).toBe(false)
  })

  it.each(['localhost', '192.168.1.5'])('still logs in to %s', async host => {
    const { port, commands } = await plainSmtpServer()
    expect(await startWith(host, port)).toBe('SMTP verified')
    expect(commands.some(line => /^AUTH/.test(line))).toBe(true)
  })
})
