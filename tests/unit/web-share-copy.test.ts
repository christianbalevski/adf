/** Browser Studio refuses a share copy whose daemon does not state that history was left out. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { browserIpc, fetchShareCopy } from '../../src/web/browser-ipc'
import type { WebTransport } from '../../src/web/transport'
import { IPC } from '../../src/shared/constants/ipc-channels'

const transport = { clientId: 'browser-tab-1', storageScope: 'scope-of-this-session' } as WebTransport
const FILE = '/agents/agent-1.adf'
const REFUSED = 'This server cannot leave history out of a copy. Update the ADF server, or choose With history.'

function setup(header: string | null, lineage?: string, omitted?: string) {
  const cancelled = vi.fn()
  const response = new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('copy')); if (header === 'agent') c.close() }, cancel: cancelled }),
    { headers: { ...(header ? { 'X-ADF-Share-Contents': header } : {}), ...(lineage ? { 'X-ADF-Share-Lineage': lineage } : {}), ...(omitted ? { 'X-ADF-Share-Omitted': omitted } : {}) } })
  const blob = vi.spyOn(response, 'blob').mockResolvedValue(new Blob(['copy']))
  const fetch = vi.fn<(url: string) => Promise<Response>>(async () => response)
  const link = { href: '', download: '', click: vi.fn() }
  vi.stubGlobal('fetch', fetch)
  vi.stubGlobal('localStorage', { getItem: () => null, setItem() {}, removeItem() {}, key: () => null, length: 0 })
  vi.stubGlobal('sessionStorage', { getItem: () => null, setItem() {}, removeItem() {} })
  vi.stubGlobal('location', { search: '', href: 'http://localhost/studio/' })
  vi.stubGlobal('window', { setInterval: vi.fn(), addEventListener: vi.fn() })
  vi.stubGlobal('document', { addEventListener: vi.fn(), createElement: () => link })
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:copy')
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  const query = () => new URL(fetch.mock.calls[0][0], 'http://localhost').searchParams
  return { blob, cancelled, link, query }
}
const save = (args: object) => browserIpc(transport, 'scope-of-this-session', 'scope-of-this-session').invoke(IPC.FILE_SHARE_SAVE_AS, args)

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('browser share copy', () => {
  for (const header of [null, 'full']) {
    it(`refuses an Agent only copy when the header is ${header ?? 'missing'}, without reading it`, async () => {
      const { blob, cancelled, link } = setup(header)
      await expect(fetchShareCopy(transport, FILE, 'agent', true)).rejects.toThrow(REFUSED)
      expect(blob).not.toHaveBeenCalled()
      expect(cancelled).toHaveBeenCalledOnce()
      expect(link.click).not.toHaveBeenCalled()
    })

    it(`does not download an Agent only copy when the header is ${header ?? 'missing'}`, async () => {
      const { link } = setup(header)
      await expect(save({ filePath: FILE, contents: 'agent' })).rejects.toThrow(REFUSED)
      expect(link.click).not.toHaveBeenCalled()
    })
  }

  it('downloads a copy the daemon states is without history', async () => {
    const { link, query } = setup('agent')
    await expect(save({ filePath: FILE, contents: 'agent' })).resolves.toEqual({ success: true, lineage: false })
    expect(query().get('contents')).toBe('agent')
    expect(query().get('mode')).toBe('share')
    expect(query().get('path')).toBe(FILE)
    expect(link.download).toBe('agent-1.adf')
    expect(link.click).toHaveBeenCalledOnce()
  })

  it('passes on the tables to leave out, and refuses a copy that does not confirm them', async () => {
    const args = { filePath: FILE, contents: 'full', omit: ['adf_inbox', 'adf_logs'] }
    for (const omitted of [undefined, '1']) {
      const { link } = setup('full', undefined, omitted)
      await expect(save(args)).rejects.toThrow('This ADF server is too old to leave out single tables. Update the ADF server, or include everything.')
      expect(link.click).not.toHaveBeenCalled()
    }
    const { link, query } = setup('full', undefined, '2')
    await expect(save(args)).resolves.toMatchObject({ success: true })
    expect(JSON.parse(query().get('omit')!)).toEqual(args.omit)
    expect(link.click).toHaveBeenCalledOnce()
  })

  it('asks for lineage only when told to, and says whether it was signed', async () => {
    for (const [answer, lineage] of [['signed', true], ['none', false], [undefined, false]] as const) {
      const { query } = setup('agent', answer)
      await expect(save({ filePath: FILE, contents: 'agent', lineage: true })).resolves.toEqual({ success: true, lineage })
      expect(query().get('lineage')).toBe('true')
    }
    const { query } = setup('agent')
    await save({ filePath: FILE, contents: 'agent', lineage: false })
    expect(query().get('lineage')).toBeNull()
  })

  it('asks for Agent only when no contents are given', async () => {
    const { query } = setup(null)
    await expect(save({ filePath: FILE })).rejects.toThrow(REFUSED)
    expect(query().get('contents')).toBe('agent')
  })

  it('accepts With history from a daemon that predates the choice', async () => {
    const { link, query } = setup(null)
    await expect(save({ filePath: FILE, contents: 'full' })).resolves.toEqual({ success: true, lineage: false })
    expect(query().get('contents')).toBe('full')
    expect(link.click).toHaveBeenCalledOnce()
  })
})
