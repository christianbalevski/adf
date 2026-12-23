import { describe, expect, it } from 'vitest'
import { ownerClientResolver } from '../../../src/shared/utils/mcp-config'
import type { McpServerRegistration } from '../../../src/shared/types/ipc.types'

describe('ownerClientResolver', () => {
  const reg = (name: string, credentialFiles?: McpServerRegistration['credentialFiles']): McpServerRegistration =>
    ({ id: name, name, type: 'http', url: `https://${name}.example.test/mcp`, oauth: true, credentialFiles })

  it('gives a server the required client file of the registration with its name, read when the connect resolves it', () => {
    let regs = [reg('other', [{ path: 'other.json', required: true }]), reg('gmail', [{ path: 'notes.txt' }, { path: 'client.json', required: true }])]
    const resolve = ownerClientResolver(() => regs)
    expect(resolve({ name: 'gmail' })).toEqual({ clientFile: 'client.json' })
    expect(resolve({ name: 'missing' })).toEqual({ clientFile: undefined })
    regs = [reg('gmail')]
    expect(resolve({ name: 'gmail' })).toEqual({ clientFile: undefined })
  })
})
