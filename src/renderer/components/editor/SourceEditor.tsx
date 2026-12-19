import { lazy, Suspense, type ComponentProps } from 'react'

const CodeMirrorEditor = lazy(() => import('./CodeMirrorEditor').then(m => ({ default: m.CodeMirrorEditor })))

// Opening chat or a rich Markdown document doesn't need CodeMirror. Keep
// the tabs and the mounted rich editor in place while source mode loads.
export function SourceEditor(props: ComponentProps<typeof CodeMirrorEditor>) {
  return (
    <Suspense fallback={null}>
      <CodeMirrorEditor {...props} />
    </Suspense>
  )
}
