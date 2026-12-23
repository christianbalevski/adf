import { getSchema } from '@tiptap/core'
import { TableKit } from '@tiptap/extension-table'
import { MarkdownManager } from '@tiptap/markdown'
import { EditorState, TextSelection } from '@tiptap/pm/state'
import { Decoration } from '@tiptap/pm/view'
import StarterKit from '@tiptap/starter-kit'
import { describe, expect, it } from 'vitest'
import { mobileTableDecorations } from '../../../src/renderer/components/editor/mobile-table'

const extensions = [StarterKit, TableKit]
const schema = getSchema(extensions)
const markdown = new MarkdownManager({ extensions })
const source = [
  'Plan',
  '',
  '| # | **Exercise** | Weight | Sets × reps |',
  '|---|---|---|---|',
  '| 1 | Press | 60 | 3 × 8 |',
  '| 2 | Row | 65 | 2 × 10 |',
  '',
  'Notes',
  '',
  '| Date | Time | Location | Comments |',
  '|---|---|---|---|',
  '| Today | Noon | Park | Bring water |',
].join('\n')

function documentState() {
  return EditorState.create({ doc: schema.nodeFromJSON(markdown.parse(source)) })
}

describe('mobile Markdown tables', () => {
  it('labels every body cell with its own table’s plain-text heading without changing the document', () => {
    const state = documentState()
    const before = markdown.serialize(state.doc.toJSON())
    const markings = mobileTableDecorations(state).find()
    expect(markings).toHaveLength(14)
    const labels = ['#', 'Exercise', 'Weight', 'Sets × reps']
    const headings = [...labels, ...labels, 'Date', 'Time', 'Location', 'Comments']
    const classes = ['mobile-records is-numbered', 'mobile-records']
    state.doc.descendants((node, pos) => {
      if (node.type.name === 'table') {
        expect(markings).toContainEqual(Decoration.node(pos, pos + node.nodeSize, { class: classes.shift()! }))
      } else if (node.type.name === 'tableCell') {
        expect(markings).toContainEqual(Decoration.node(pos, pos + node.nodeSize, { 'data-label': headings.shift()! }))
      }
    })
    expect(markdown.serialize(state.doc.toJSON())).toBe(before)
  })

  it('reuses labels on selection changes and recomputes them after a document edit', () => {
    const state = documentState()
    const labels = mobileTableDecorations(state)
    const selected = state.apply(state.tr.setSelection(TextSelection.create(state.doc, 1, 3)))
    expect(mobileTableDecorations(selected)).toBe(labels)
    expect(mobileTableDecorations(selected.apply(selected.tr.insertText('New')))).not.toBe(labels)
  })

  it('leaves narrow, headerless, merged, and uneven tables in their original layout', () => {
    const cell = (type: string, text: string, attrs = {}) =>
      schema.node(type, attrs, schema.node('paragraph', null, text ? schema.text(text) : null))
    const row = (type: string, count = 4) =>
      Array.from({ length: count }, (_, i) => cell(type, String(i)))
    const header = row('tableHeader')
    const body = row('tableCell')
    for (const rows of [
      [header.slice(1), body.slice(1)],
      [header],
      [body, body],
      [header, header, body],
      [[cell('tableHeader', ' '), ...header.slice(1)], body],
      [header, [cell('tableCell', 'X', { rowspan: 2 }), ...body.slice(1)]],
      [[cell('tableHeader', 'X', { colspan: 2 }), ...header.slice(1)], body],
      [header, body.slice(1)],
    ]) {
      const table = schema.node('table', null, rows.map(cells => schema.node('tableRow', null, cells)))
      const state = EditorState.create({ doc: schema.node('doc', null, table) })
      expect(mobileTableDecorations(state).find()).toHaveLength(0)
    }
  })
})
