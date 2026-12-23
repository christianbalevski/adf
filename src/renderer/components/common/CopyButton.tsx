import { useRef, useState, type ComponentProps } from 'react'
import { Button } from '../ui'

/** Copies `text`, then shows "Copied" (or "Failed") for a moment. `onResult` hears which. */
export function CopyButton({ text, onResult, children = 'Copy', ...button }: {
  text: string
  onResult?: (copied: boolean) => void
} & Omit<ComponentProps<typeof Button>, 'onClick'>) {
  const [result, setResult] = useState<'Copied' | 'Failed' | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const copy = async () => {
    // Browsers expose no clipboard on plain http: that lands in the catch too.
    const copied = await Promise.resolve().then(() => navigator.clipboard.writeText(text)).then(() => true, () => false)
    setResult(copied ? 'Copied' : 'Failed')
    onResult?.(copied)
    clearTimeout(timer.current)
    timer.current = setTimeout(() => setResult(null), 1500)
  }
  return <Button {...button} onClick={() => void copy()}>{result ?? children}</Button>
}
