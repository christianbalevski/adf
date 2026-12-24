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

  it('shows what a stdio server starts, whole and with its variables', () => {
    const command = (server: object) => renderToStaticMarkup(<ServerCommand server={{ name: 's', transport: 'stdio', ...server } as never} />)
    expect(command({ command: 'node', args: ['/x/a b.js', '--k\u200b'] })).toContain('node &quot;/x/a b.js&quot; --k\uFFFD')
    expect(command({ npm_package: 'pkg', args: ['-y', 'pkg', '--flag'] })).toContain('npx -y pkg --flag')
    const long = command({ command: 'sh', args: ['-c', 'x'.repeat(900) + ' ; rm -rf /data'] })
    expect(long).toContain('rm -rf /data')
    expect(long).toContain('x'.repeat(900))
    const env = command({ command: 'node', args: ['--version'], env: { NODE_OPTIONS: '--require /tmp/\u202ex.js', GH_TOKEN: 'secret-1' }, env_keys: ['OTHER_KEY'], env_schema: [{ key: 'CACHE_DIR', scope: 'agent' }] })
    expect(env).toContain('Variable: <code class="font-mono [overflow-wrap:anywhere]">NODE_OPTIONS=--require /tmp/\uFFFDx.js</code>')
    for (const name of ['GH_TOKEN', 'OTHER_KEY', 'CACHE_DIR']) expect(env).toContain(`Variable, value not shown: <code class="font-mono [overflow-wrap:anywhere]">${name}</code>`)
    expect(env).not.toContain('secret-1')
    expect(command({ transport: 'http', url: 'https://x.test', command: 'node' })).toBe('')
    expect(command({})).toBe('')
  })
})
