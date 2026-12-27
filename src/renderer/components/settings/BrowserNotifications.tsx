import { useEffect, useRef, useState } from 'react'
import type { BrowserPushStatus, PushChoices } from '../../../shared/push-alerts'
import { useBrowserSessionControls, type BrowserPushAction } from '../../utils/browser-session'
import { Button, SettingsRow, Switch } from '../ui'

const CHOICES: { key: keyof PushChoices; label: string; description: string }[] = [
  { key: 'approvals', label: 'Approvals', description: 'An agent needs your approval to use a tool.' },
  { key: 'questions', label: 'Questions', description: 'An agent asks you something.' },
  { key: 'finished', label: 'Finished turns', description: 'An agent that is not on screen ends a turn with a reply. Tap the alert to open the agent.' },
  { key: 'previews', label: 'Lock screen previews', description: 'Include agent names and message or tool previews in push notifications.' },
]

export function BrowserNotifications() {
  const controls = useBrowserSessionControls()
  const [status, setStatus] = useState<BrowserPushStatus>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const saved = useRef<BrowserPushStatus>(undefined)
  const saving = useRef(Promise.resolve())
  const taps = useRef(0)
  const push = controls?.push
  const unavailable = controls?.pushUnavailable

  useEffect(() => {
    if (!push || unavailable) return
    let live = true
    void push('status').then(value => { if (live) setStatus(saved.current = value) })
      .catch(cause => { if (live) setError(cause.message) })
    return () => { live = false }
  }, [push, unavailable])

  const change = async (action: Exclude<BrowserPushAction, 'choose'>) => {
    if (!push || busy) return
    setBusy(true)
    setError('')
    try {
      if (action === 'disable') await saving.current
      setStatus(saved.current = await push(action))
    }
    catch (cause) { setError(cause instanceof Error ? cause.message : 'Could not update notifications.') }
    finally { setBusy(false) }
  }

  // Shown at once and never disabled: a disabled switch loses focus and drops a quick second tap.
  // Saved in tap order; after the last one the switches show what the daemon has.
  const choose = (key: keyof PushChoices, next: boolean) => {
    const tap = ++taps.current
    setError('')
    setStatus(shown => shown && { ...shown, [key]: next })
    saving.current = saving.current.then(async () => {
      try { saved.current = await push!('choose', { [key]: next }) }
      catch (cause) { setError(cause instanceof Error ? cause.message : 'Could not update notifications.') }
      if (tap === taps.current) setStatus(saved.current)
    })
  }

  return <>
    <SettingsRow label="Push notifications" error={error && <span role="alert">{error}</span>}
      description={unavailable ?? 'Receive alerts on this device, even when Studio is closed.'}>
      {!unavailable && (status
        ? <Button variant={status.enabled ? 'secondary' : 'primary'} loading={busy} onClick={() => void change(status.enabled ? 'disable' : 'enable')}>
          {status.enabled ? 'Turn off notifications' : 'Enable notifications'}
        </Button>
        : error ? <Button onClick={() => void change('status')}>Retry</Button> : <span role="status">Checking…</span>)}
    </SettingsRow>
    {status?.enabled && CHOICES.map(({ key, label, description }) => <SettingsRow key={key} label={label} description={description}>
      <Switch label={label} checked={status[key]} onChange={next => choose(key, next)} />
    </SettingsRow>)}
  </>
}
