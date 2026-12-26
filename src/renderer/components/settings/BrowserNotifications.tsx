import { useEffect, useState } from 'react'
import type { BrowserPushStatus, PushChoices } from '../../../shared/push-alerts'
import { useBrowserSessionControls, type BrowserPushAction } from '../../utils/browser-session'
import { Button, SettingsRow, Switch } from '../ui'

const CHOICES: { key: keyof PushChoices; label: string; description: string }[] = [
  { key: 'approvals', label: 'Approvals', description: 'An agent needs your approval to use a tool.' },
  { key: 'questions', label: 'Questions', description: 'An agent asks you something.' },
  { key: 'finished', label: 'Finished turns', description: 'An agent that is not open in any Studio ends a turn with a reply. Tap the alert to open the agent.' },
  { key: 'previews', label: 'Lock screen previews', description: 'Include agent names and message or tool previews in push notifications.' },
]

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

  const change = async (action: Exclude<BrowserPushAction, 'choose'>) => {
    if (!push || busy) return
    setBusy(true)
    setError('')
    try { setStatus(await push(action)) }
    catch (cause) { setError(cause instanceof Error ? cause.message : 'Could not update notifications.') }
    finally { setBusy(false) }
  }

  // Shown at once and never disabled: a disabled switch loses focus and drops a quick second tap.
  const choose = async (key: keyof PushChoices, next: boolean) => {
    const show = (value: boolean) => setStatus(shown => shown && { ...shown, [key]: value })
    setError('')
    show(next)
    try {
      const saved = await push!('choose', { [key]: next })
      if (!saved.enabled) setStatus(saved)
    } catch (cause) {
      show(!next)
      setError(cause instanceof Error ? cause.message : 'Could not update notifications.')
    }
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
      <Switch label={label} checked={status[key]} onChange={next => void choose(key, next)} />
    </SettingsRow>)}
  </>
}
