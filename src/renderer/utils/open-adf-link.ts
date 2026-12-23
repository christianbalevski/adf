import { useEditorTabsStore } from '../stores/editor-tabs.store'
import { useAppStore } from '../stores/app.store'
import { captureAgentView, isCurrentAgentView, type AgentView } from './agent-view'
import { reportFailure } from '../stores/failure-notices.store'
import { openApi } from './runtime-api'
import { resolveImageMime } from '../../shared/utils/image-files'
import { downloadAgentFile } from './agent-file-actions'

const ADF_FILE_PREFIX = 'adf-file://'

export function isAdfFileUrl(href: string): boolean {
  return href.startsWith(ADF_FILE_PREFIX)
}

export function extractAdfFilePath(href: string): string {
  return decodeURIComponent(
    href.slice(ADF_FILE_PREFIX.length).split('?')[0].split('#')[0].replace(/\/+$/, '')
  )
}

/** A binary file no editor tab can show (anything but an image): the link saves it to disk. */
function downloadsInstead(path: string, binary: boolean, mimeType?: string | null): boolean {
  return binary && !resolveImageMime(path, mimeType)
}

export async function openAdfFileLink(href: string): Promise<void> {
  const view = captureAgentView()
  try {
    const filePath = extractAdfFilePath(href)
    if (!filePath) throw new Error('The link has no file path.')
    await revealFile(filePath, view)
  } catch (error) {
    if (isCurrentAgentView(view)) reportFailure('Could not open the linked file', error)
  }
}

async function revealFile(filePath: string, view: AgentView): Promise<void> {
  // If tab is already open, just activate it
  const existing = useEditorTabsStore.getState().tabs.find(t => t.path === filePath)
  if (existing && existing.kind === 'file' && downloadsInstead(filePath, existing.isBinary, existing.mimeType)) {
    await downloadAgentFile(filePath)
    return
  }
  if (existing) {
    useEditorTabsStore.getState().setActiveTab(filePath)
    // Loops can cover the editor while this file is still its active tab.
    // Reveal it explicitly even when the selected path has not changed.
    useAppStore.getState().setCenterChatTabActive(false)
    return
  }

  const result = await openApi()?.readInternalFile(filePath)
  if (!isCurrentAgentView(view)) return
  // Some Markdown uses a URL-style third slash. Preserve exact paths first,
  // including files stored with a leading slash.
  if (result?.content == null && filePath.startsWith('/') && filePath.length > 1) {
    return revealFile(filePath.replace(/^\/+/, ''), view)
  }
  if (result?.content == null) throw new Error(`“${filePath}” was not found in this agent.`)
  if (downloadsInstead(filePath, result.binary, result.mimeType)) {
    await downloadAgentFile(filePath)
    return
  }
  useEditorTabsStore.getState().openTab(filePath, result.binary ? '' : result.content, result.binary, result.mimeType, result.revision)
  useAppStore.getState().setCenterChatTabActive(false)
}
