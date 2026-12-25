import { useCallback, useRef, useState } from 'react'
import { create } from 'zustand'
import { CLIPBOARD_LIMIT, limitClipboard, type DesktopClient } from '../../../shared/desktop-frame'

/**
 * Paste and Copy of the Computer tab: plain text between the user's clipboard
 * and the desktop's, each way only when its button is clicked.
 *
 * Browsers give no clipboard on plain http, and may refuse it: a text box
 * takes its place.
 */

/** The connected desktop's actions, for the buttons on its tab (TabBar); null while there is none. */
export const useDesktopClipboardActions = create<{ actions: { paste(): Promise<void>; copy(): Promise<void> } | null }>(() => ({ actions: null }))

const onlyFirst = (done: string) => `Only the first ${CLIPBOARD_LIMIT.toLocaleString('en-US')} characters were ${done}.`

/** `connect` takes a connected desktop and returns its cleanup; `panel` is the notice or text box to show over the desktop. */
export function useDesktopClipboard() {
  const desktop = useRef<DesktopClient | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  /** The text box: `text` to copy by hand, or null to paste into it. */
  const [box, setBox] = useState<{ text: string | null } | null>(null)

  const send = useCallback((raw: string) => {
    const { text, cut } = limitClipboard(raw)
    if (!text) { setNotice('Your clipboard has no text.'); return }
    if (!desktop.current) { setNotice('The desktop is not connected.'); return }
    desktop.current.paste(text)
    desktop.current.focus()
    setBox(null)
    setNotice(`${cut ? onlyFirst('sent') : 'Sent to the desktop’s clipboard.'} Paste it there with Ctrl+V.`)
  }, [])

  const connect = useCallback((client: DesktopClient) => {
    const paste = async () => {
      setBox(null)
      setNotice(null)
      const raw = await Promise.resolve().then(() => navigator.clipboard.readText()).catch(() => null)
      // The browser may have asked first, and the desktop gone meanwhile.
      if (desktop.current !== client) return
      if (raw === null) setBox({ text: null })
      else send(raw)
    }
    const copy = async () => {
      setBox(null)
      setNotice(null)
      const copied = await client.copied()
      if (desktop.current !== client) return
      if (!copied) { setNotice('The desktop did not answer. Nothing was copied.'); return }
      const { text, cut } = copied
      if (!text) { setNotice('Nothing was copied in the desktop yet.'); return }
      const done = await Promise.resolve().then(() => navigator.clipboard.writeText(text)).then(() => true, () => false)
      setNotice(cut ? onlyFirst('copied') : done ? 'Copied from the desktop.' : null)
      if (!done) setBox({ text })
    }
    desktop.current = client
    useDesktopClipboardActions.setState({ actions: { paste, copy } })
    return () => {
      desktop.current = null
      useDesktopClipboardActions.setState({ actions: null })
    }
  }, [send])

  const panel = box ? (
    <form
      className="absolute right-3 top-3 w-72 rounded-[var(--adf-ui-control-radius)] border border-[var(--adf-ui-border)] bg-surface-1 p-3 text-[12px] text-[var(--adf-ui-text)] shadow-lg"
      onSubmit={(e) => { e.preventDefault(); send(String(new FormData(e.currentTarget).get('text') ?? '')) }}
    >
      <label>
        {box.text === null ? 'Text for the desktop’s clipboard' : 'Copied in the desktop'}
        <textarea
          name="text"
          autoFocus
          rows={4}
          readOnly={box.text !== null}
          defaultValue={box.text ?? ''}
          onFocus={(e) => e.currentTarget.select()}
          className="mt-1 w-full resize-none rounded-sm border border-[var(--adf-ui-border)] bg-transparent p-1"
        />
      </label>
      {notice && <p role="status" className="mt-1 text-[var(--adf-ui-text-muted)]">{notice}</p>}
      <div className="mt-2 flex justify-end gap-3">
        <button type="button" onClick={() => { setBox(null); setNotice(null) }}>Close</button>
        {box.text === null && <button type="submit" className="text-[var(--adf-ui-accent)]">Send</button>}
      </div>
    </form>
  ) : notice && (
    <p role="status" onAnimationEnd={() => setNotice(null)} className="adf-desktop-notice pointer-events-none absolute right-3 top-3 rounded-[var(--adf-ui-control-radius)] border border-[var(--adf-ui-border)] bg-surface-1 px-3 py-2 text-[12px] text-[var(--adf-ui-text)] shadow-lg">{notice}</p>
  )

  return { connect, panel }
}
