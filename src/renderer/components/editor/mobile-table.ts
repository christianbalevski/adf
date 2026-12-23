import type { Node } from '@tiptap/pm/model'
import type { EditorState } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'

const cache = new WeakMap<Node, DecorationSet>()

/** Only flatten tables with an unambiguous header for each value. */
function columnLabels(table: Node): string[] | null {
  const header = table.firstChild
  if (!header || header.childCount < 4 || table.childCount < 2) return null
  const regular = table.children.every((row, index) =>
    row.childCount === header.childCount && row.children.every(cell =>
      cell.type.name === (index === 0 ? 'tableHeader' : 'tableCell') &&
      cell.attrs.colspan === 1 && cell.attrs.rowspan === 1))
  if (!regular) return null
  const labels = header.children.map(cell => cell.textBetween(0, cell.content.size, ' ', ' ').trim())
  return labels.every(Boolean) ? labels : null
}

/** View-only labels leave the stored Markdown and selection positions intact. */
export function mobileTableDecorations({ doc }: EditorState): DecorationSet {
  const cached = cache.get(doc)
  if (cached) return cached
  const decorations: Decoration[] = []
  doc.descendants((table, pos) => {
    if (table.type.name !== 'table') return
    const labels = columnLabels(table)
    if (!labels) return false
    const numbered = /^(?:#|no\.?|number)$/i.test(labels[0])
    decorations.push(Decoration.node(pos, pos + table.nodeSize, {
      class: numbered ? 'mobile-records is-numbered' : 'mobile-records',
    }))
    table.forEach((row, rowOffset, index) => {
      if (index === 0) return
      row.forEach((cell, cellOffset, column) => {
        // Both the table and row contribute an opening token.
        const from = pos + rowOffset + cellOffset + 2
        decorations.push(Decoration.node(from, from + cell.nodeSize, { 'data-label': labels[column] }))
      })
    })
    return false
  })
  const result = DecorationSet.create(doc, decorations)
  cache.set(doc, result)
  return result
}
