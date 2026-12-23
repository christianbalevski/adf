import { useEffect, useState } from 'react'
import { useBrowserSessionControls, type BrowserPushStatus } from '../../utils/browser-session'
import { Button, SettingsRow, Switch } from '../ui'

export function BrowserNotifications() {
  const controls = useBrowserSessionControls()
  const [status, setStatus] = useState<BrowserPushStatus>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const push = controls?.push
  const unavailable = controls?.pushUnavailable

  useEffect(() => {
    if (!push || unavailable) return
    let live = true
    void push('status').then(value => { if (live) setStatus(value) })
      .catch(cause => { if (live) setError(cause.message) })
    return () => { live = false }
  }, [push, unavailable])

  const change = async (action: 'status' | 'enable' | 'disable' | 'previews', previews?: boolean) => {
    if (!push || busy) return
    setBusy(true)
    setError('')
    try { setStatus(await push(action, previews)) }
    catch (cause) { setError(cause instanceof Error ? cause.message : 'Could not update notifications.') }
    finally { setBusy(false) }
  }

  return <>
    <SettingsRow label="Push notifications" error={error && <span role="alert">{error}</span>}
      description={unavailable ?? 'Receive approvals, questions and finished turns on this device, even when Studio is closed. Tap a finished-turn alert to open the agent.'}>
      {!unavailable && (status
        ? <Button variant={status.enabled ? 'secondary' : 'primary'} loading={busy} onClick={() => void change(status.enabled ? 'disable' : 'enable')}>
          {status.enabled ? 'Turn off notifications' : 'Enable notifications'}
        </Button>
        : error ? <Button onClick={() => void change('status')}>Retry</Button> : <span role="status">Checking…</span>)}
    </SettingsRow>
    {status?.enabled && <SettingsRow label="Lock screen previews" description="Include agent names and message or tool previews in push notifications.">
      <Switch label="Lock screen previews" disabled={busy} checked={status.previews} onChange={next => void change('previews', next)} />
    </SettingsRow>}
  </>
}
