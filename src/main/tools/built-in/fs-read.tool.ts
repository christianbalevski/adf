import { z } from 'zod'
import { zodToJsonSchema } from 'zod-to-json-schema'
import type { Tool } from '../tool.interface'
import type { AdfWorkspace } from '../../adf/adf-workspace'
import type { ToolResult, ToolProviderFormat } from '../../../shared/types/tool.types'
import { isTextMime } from './mime-utils'
import { emitUmbilicalEvent } from '../../runtime/emit-umbilical'
import { jsonResult } from '../json-result'

const InputSchema = z.object({
  path: z.string().describe('File path to read.'),
  start_line: z
    .number()
    .int()
    .positive()
    .optional()
    .describe('Start line number (1-indexed). Text files only.'),
  end_line: z
    .number()
    .int()
    .positive()
    .optional()
    .describe('End line number (1-indexed, inclusive). Text files only.')
})

/**
 * Read a file from the VFS. Returns the full file record as JSON:
 * { path, content, mime_type, size, protection, created_at, updated_at }.
 *
 * Text files return text content (use start_line/end_line for large files).
 * Binary files return base64 content in code execution; in chat, the executor
 * strips binary content — use code execution to process binary data.
 *
 * No truncation, no line numbers. The executor handles context-window guards.
 */
export class FsReadTool implements Tool {
  readonly name = 'fs_read'
  readonly description =
    'Read a file from the VFS. Returns the full file record: content, mime_type, size, protection, timestamps. ' +
    'Text files return text content (use start_line/end_line for large files). ' +
    'Binary files return base64 content in code execution; in chat, binary files return metadata only — ' +
    'use code execution to process binary data programmatically.'
  readonly inputSchema = InputSchema
  readonly category = 'filesystem' as const

  async execute(input: unknown, workspace: AdfWorkspace): Promise<ToolResult> {
    const { path, start_line, end_line } = input as z.infer<typeof InputSchema>
    const ranged = start_line !== undefined || end_line !== undefined
    const lines = (text: string | Buffer) => lineRange(text, start_line ?? 1, end_line ?? Infinity)

    // README.md (canonical) / mind.md: synthesized row
    if (path === 'README.md' || path === 'document.md' || path === 'mind.md') {
      const content = path === 'mind.md' ? workspace.readMind() : workspace.readDocument()
      if (content === null) {
        return { content: `File not found: "${path}"`, isError: true }
      }
      const size = Buffer.byteLength(content, 'utf-8')
      emitUmbilicalEvent({ event_type: 'file.read', payload: { path, bytes: size } })
      return jsonResult({
        path,
        content: ranged ? lines(content) : content,
        mime_type: 'text/markdown',
        size,
        protection: 'no_delete',
        created_at: null,
        updated_at: null
      })
    }

    const entry = workspace.getDatabase().readFile(path)
    if (!entry) {
      return { content: `File not found: "${path}"`, isError: true }
    }

    // Binary files are returned as base64.
    const content = !isTextMime(entry.mime_type)
      ? entry.content.toString('base64')
      : ranged ? lines(entry.content) : entry.content.toString('utf-8')

    emitUmbilicalEvent({
      event_type: 'file.read',
      payload: { path: entry.path, bytes: entry.size }
    })
    return jsonResult({
      path: entry.path,
      content,
      mime_type: entry.mime_type ?? null,
      size: entry.size,
      protection: entry.protection,
      authorized: entry.authorized,
      created_at: entry.created_at,
      updated_at: entry.updated_at
    })
  }

  toProviderFormat(): ToolProviderFormat {
    return {
      name: this.name,
      description: this.description,
      input_schema: zodToJsonSchema(this.inputSchema) as Record<string, unknown>
    }
  }
}

/**
 * Lines `start`..`end` (1-indexed, inclusive) of `text`, the same as
 * `text.split('\n').slice(start - 1, end).join('\n')`, found by scanning for
 * newlines so a range near the top of a large file decodes only that range.
 */
function lineRange(text: string | Buffer, start: number, end: number): string {
  let from = 0
  for (let line = 1; line < start; line++) {
    const newline = text.indexOf('\n', from)
    if (newline === -1) return ''
    from = newline + 1
  }
  // The newline that closes line `end`, or the end of the text.
  let to = from - 1
  for (let line = start; line <= end; line++) {
    const newline = text.indexOf('\n', to + 1)
    if (newline === -1) {
      to = text.length
      break
    }
    to = newline
  }
  to = Math.max(from, to)
  return typeof text === 'string' ? text.slice(from, to) : text.toString('utf-8', from, to)
}
