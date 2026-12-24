import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mount } from './support/host-render'
import { EndpointField, HiddenTextNote, savedEndpoint, ServerCommand, shownEndpoint } from '../../../src/renderer/components/agent/config-file-text'

;(globalThis as { React?: typeof React }).React = React

afterEach(() => vi.unstubAllGlobals())

describe('text of the file in the config form', () => {
  it('shows an input’s text once more only when it has characters that hide or reorder text', () => {
    const note = (value?: string) => renderToStaticMarkup(<HiddenTextNote value={value} />)
    expect(note('Größe 1\nnext\tline 日本')).toBe('')
    expect(note(undefined)).toBe('')
    expect(note('lab\u202Etsoh')).toContain('lab\uFFFDtsoh')
    expect(note('lab\u202Etsoh')).not.toContain('\u202E')
  })

  it('hides the secret variables of a stream binding, and keeps them when the text is saved', () => {
    const side = { kind: 'process' as const, isolation: 'host' as const, command: ['psql'], env: { DB_PASSWORD: 'hunter2', LANG: 'C' } }
    const shown = shownEndpoint(side)
    expect(shown.env).toEqual({ DB_PASSWORD: '(hidden, 7 characters)', LANG: 'C' })
    expect(savedEndpoint({ ...shown, command: ['psql', '-q'] }, side)).toEqual({ ...side, command: ['psql', '-q'] })
    expect(savedEndpoint({ ...shown, env: { DB_PASSWORD: 'new' } }, side).env).toEqual({ DB_PASSWORD: 'new' })
    // The placeholder is never saved as a value.
    expect(() => savedEndpoint({ ...shown, env: { DB_PASS: shown.env!.DB_PASSWORD } }, side)).toThrow('DB_PASS')
    expect(() => savedEndpoint(shown, { kind: 'umbilical' })).toThrow('DB_PASSWORD')
    const tcp = { kind: 'tcp' as const, host: 'h', port: 1 }
    expect(savedEndpoint(shownEndpoint(tcp), side)).toBe(tcp)
  })

  it('says why a side of a stream binding was not saved', async () => {
    vi.stubGlobal('document', { activeElement: null })
    vi.stubGlobal('window', new EventTarget())
    const side = { kind: 'process' as const, isolation: 'host' as const, command: ['psql'], env: { DB_PASSWORD: 'hunter2' } }
    const onSave = vi.fn()
    const form = mount(<EndpointField label="a" entry="pipe" endpoint={side} onSave={onSave} />)
    const leave = async (value: string) => {
      for (const handler of ['onChange', 'onBlur']) {
        ;(form.find((n) => n.type === 'textarea')[0].props[handler] as (e: unknown) => void)({ target: { value } })
        await new Promise((r) => setTimeout(r, 5))
      }
    }
    const shown = shownEndpoint(side)
    await leave(JSON.stringify({ ...shown, env: { DB_PASS: shown.env!.DB_PASSWORD } }))
    expect(form.text()).toContain('Not saved. Type the value of DB_PASS: a hidden value stays only with the name it had.')
    await leave('{')
    expect(form.text()).toContain('Not saved: this is not valid JSON.')
    expect(onSave).not.toHaveBeenCalled()
    await leave(JSON.stringify({ ...shown, command: ['psql', '-q'] }))
    expect(onSave).toHaveBeenCalledWith({ ...side, command: ['psql', '-q'] })
    expect(form.text()).not.toContain('Not saved')
    form.unmount()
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
