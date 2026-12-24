import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { HiddenTextNote, ServerCommand } from '../../../src/renderer/components/agent/config-file-text'

;(globalThis as { React?: typeof React }).React = React

describe('text of the file in the config form', () => {
  it('shows an input’s text once more only when it has characters that hide or reorder text', () => {
    const note = (value?: string) => renderToStaticMarkup(<HiddenTextNote value={value} />)
    expect(note('Größe 1\nnext\tline 日本')).toBe('')
    expect(note(undefined)).toBe('')
    expect(note('lab\u202Etsoh')).toContain('lab\uFFFDtsoh')
    expect(note('lab\u202Etsoh')).not.toContain('\u202E')
  })

  it('shows what a stdio server starts, without its middle when it is long', () => {
    const command = (server: object) => renderToStaticMarkup(<ServerCommand server={{ name: 's', transport: 'stdio', ...server } as never} />)
    expect(command({ command: 'node', args: ['/x/a b.js', '--k\u200b'] })).toContain('node &quot;/x/a b.js&quot; --k\uFFFD')
    expect(command({ npm_package: 'pkg', args: ['-y', 'pkg', '--flag'] })).toContain('npx -y pkg --flag')
    const long = command({ command: 'sh', args: ['-c', 'x'.repeat(900) + ' ; rm -rf /data'] })
    expect(long).toContain('rm -rf /data')
    expect(long).toMatch(/shortened, 9\d\d characters/)
    expect(command({ transport: 'http', url: 'https://x.test', command: 'node' })).toBe('')
    expect(command({})).toBe('')
  })
})
