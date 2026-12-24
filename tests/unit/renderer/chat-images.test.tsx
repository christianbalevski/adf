import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AttachedImage, AttachmentList } from '../../../src/renderer/components/agent/ChatAttachments'
import { useAppStore } from '../../../src/renderer/stores/app.store'
import { useEditorTabsStore } from '../../../src/renderer/stores/editor-tabs.store'
import { setMediaUrlResolver } from '../../../src/renderer/utils/media-url'
import { adfFileUrl, displayAttachment } from '../../../src/shared/utils/file-ref'

const readInternalFile = vi.hoisted(() => vi.fn())
vi.mock('../../../src/renderer/utils/runtime-api', () => ({ openApi: () => ({ readInternalFile }) }))

const path = 'photos/100% #1.png'
const attachment = displayAttachment({ path, mime_type: 'image/png', size: 10 })

beforeEach(() => {
  vi.stubGlobal('React', React)
  readInternalFile.mockReset().mockResolvedValue({ content: '', binary: true, mimeType: 'image/png' })
  useEditorTabsStore.getState().reset()
  useAppStore.setState({ chatPlacement: 'center', centerChatTabActive: true })
})
afterEach(() => {
  vi.unstubAllGlobals()
  setMediaUrlResolver(url => url)
})

describe('chat images', () => {
  it('opens the original file in an editor tab, even when the browser rewrites its preview URL', async () => {
    setMediaUrlResolver(() => '/web/file?preview')
    let button!: React.ReactElement<{ onClick: () => void }>
    function Probe() {
      button = AttachedImage({ url: adfFileUrl(path), className: '' }) as typeof button
      return button
    }
    const html = renderToStaticMarkup(<Probe />)
    expect(html).toContain('<button')
    expect(html).toContain('src="/web/file?preview"')
    button.props.onClick()
    await Promise.resolve()
    expect(readInternalFile).toHaveBeenCalledWith(path)
    expect(useEditorTabsStore.getState().activeTabPath).toBe(path)
    expect(useAppStore.getState().centerChatTabActive).toBe(false)

    useAppStore.getState().setCenterChatTabActive(true)
    button.props.onClick()
    expect(useEditorTabsStore.getState().tabs).toHaveLength(1)
    expect(useAppStore.getState().centerChatTabActive).toBe(false)
    expect(readInternalFile).toHaveBeenCalledTimes(1)
  })

  it('offers a tab for image chips and keeps deleted files and inline data inert', () => {
    const html = renderToStaticMarkup(<AttachmentList attachments={[attachment, { ...attachment, deleted: true }]} />)
    expect(html.match(/<button/g)).toHaveLength(1)
    expect(html).toContain('Open 100% #1.png in a tab')
    expect(html).toContain('[deleted: 100% #1.png]')
    for (const url of ['data:image/png;base64,aGVsbG8=', 'https://example.test/photo.png']) {
      expect(renderToStaticMarkup(<AttachedImage url={url} className="" />)).not.toContain('<button')
    }
  })
})
