import { Component, lazy, Suspense, type ComponentType, type ReactNode } from 'react'
import { Button } from '../ui'
import { useBrowserSessionControls } from '../../utils/browser-session'

/**
 * A component whose code loads when it is first shown. Show it in a
 * LoadBoundary with its `reload`: `lazy` keeps a failed import for good, so
 * another attempt needs another `lazy`.
 */
export function onDemand<P extends object>(load: () => Promise<ComponentType<P>>): ComponentType<P> & { reload: () => void } {
  const attempt = () => lazy(async () => ({ default: await load() })) as ComponentType<P>
  let Part = attempt()
  return Object.assign((props: P) => <Part {...props} />, { reload: () => { Part = attempt() } })
}

/** Where an `onDemand` part goes: `loading` until it is there, `failed` if it cannot be shown. The rest of Studio stays as it is. */
export class LoadBoundary extends Component<
  { reload: () => void; loading: ReactNode; failed: (retry: () => void) => ReactNode; children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  componentDidCatch(error: Error) {
    console.error('[LoadBoundary] A part of Studio could not be shown:', error)
  }

  private readonly retry = () => {
    this.props.reload()
    this.setState({ failed: false })
  }

  render() {
    if (this.state.failed) return this.props.failed(this.retry)
    return <Suspense fallback={this.props.loading}>{this.props.children}</Suspense>
  }
}

/**
 * The text and buttons for a part that could not load. A retry cannot help
 * once an update replaced the files, and not always in Safari, which remembers
 * that a file another one imports failed: those take a new page.
 */
export function LoadFailed({ what, retry }: { what: string; retry: () => void }) {
  const reloadStudio = useBrowserSessionControls()?.reload
  return (
    <div role="alert" className="flex flex-col items-center gap-3 text-center text-sm text-[var(--adf-ui-text-muted)]">
      <p>{what} could not load. If Retry does not help, {reloadStudio ? 'reload' : 'restart'} Studio.</p>
      <div className="flex gap-2">
        <Button onClick={retry}>Retry</Button>
        {reloadStudio && <Button onClick={() => { void reloadStudio() }}>Reload Studio</Button>}
      </div>
    </div>
  )
}
