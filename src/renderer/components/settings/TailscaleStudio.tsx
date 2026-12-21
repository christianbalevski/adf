import { useEffect, useRef, useState } from 'react'
import type { RemoteAccessStatus } from '../../../shared/types/remote-access.types'
import type { RemoteAccessResult } from '../../../shared/types/remote-access-ipc.types'
import { Dialog } from '../common/Dialog'
import { Button, TextInput } from '../ui'
import { DEFAULT_STUDIO_HTTPS_PORT, httpsPortOf, parseHttpsPort, supportsPrivateServe } from '../../../shared/utils/tailscale-serve'
import { PairingCodePanel, type useDeviceAccess } from './RemoteAccessSettings'
import { SectionRow, StateDot } from './page-section'

export function studioLink(status: RemoteAccessStatus): string | null {
  const { tailscale } = status
  if (!status.enabled || status.state !== 'on' || !status.networks.some(n => n.kind === 'tailnet' && n.allowed) ||
      !supportsPrivateServe(tailscale.serveCommand) || tailscale.state !== 'running' || tailscale.serve !== 'on' || !tailscale.httpsUrl) return null
  try {
    const url = new URL(tailscale.httpsUrl)
    if (url.protocol !== 'https:' || !url.hostname.endsWith('.ts.net') || !status.hostNames.includes(url.hostname) ||
        url.origin !== tailscale.httpsUrl) return null
    return url.origin + '/studio/'
  } catch { return null }
}

type Access = ReturnType<typeof useDeviceAccess>

export function TailscaleStudio({ access }: { access: Access }) {
  const { view, setView } = access
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [copied, setCopied] = useState('')
  const [showPhone, setShowPhone] = useState(false)
  const [draft, setDraft] = useState<string | null>(null)
  useEffect(() => { setDraft(null) }, [view?.status?.tailscale.httpsUrl])
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(''), 1800)
    return () => clearTimeout(timer)
  }, [copied])
  const status = view?.status
  if (!view?.available || !status || status.tailscale.state === 'absent') return null
  const ts = status.tailscale
  const network = status.networks.find(n => n.kind === 'tailnet')
  const url = studioLink(status)
  const portText = draft ?? String(url ? httpsPortOf(url) : DEFAULT_STUDIO_HTTPS_PORT)
  const port = parseHttpsPort(portText)
  const busy = pending || access.busy
  const run = async (action: () => Promise<RemoteAccessResult>, requestedPort?: number) => {
    if (busy) return
    setPending(true)
    setError('')
    try {
      const result = await action()
      if (result.ok) {
        setView(result.view)
        const next = result.view.status && studioLink(result.view.status)
        if (requestedPort && (!next || httpsPortOf(next) !== requestedPort)) {
          setError('Studio could not verify the private link. Check Tailscale Serve and refresh.')
        }
      } else if (result.code !== 'cancelled') setError(result.error)
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Could not reach this server.') }
    finally { setPending(false) }
  }
  const refresh = async (): Promise<RemoteAccessResult> => ({ ok: true, view: await window.adfApi.getRemoteAccess({ refresh: true }) })
  const copy = async () => {
    if (!url) return
    setError('')
    try { await navigator.clipboard.writeText(url); setCopied(url) }
    catch { setError('Select the link to copy it manually.') }
  }

  let help = 'Use a private HTTPS link on devices connected to your tailnet. Pairing is required.'
  let label = 'Refresh'
  let action = () => run(refresh)
  let canEnable = false
  const enable = () => port && run(() => window.adfApi.setRemoteTailscaleServe(true, port), port)
  if (ts.state !== 'running') help = 'Connect this computer to Tailscale, then refresh.'
  else if (!status.enabled) {
    help = 'Turn on remote access to set up an HTTPS link for your phone.'
    label = 'Turn on remote access'
    action = () => run(() => window.adfApi.setRemoteAccess({ enabled: true }))
  } else if (!network?.allowed) {
    help = network?.id ? 'Allow this tailnet to reach the server. Paired devices have full control of your agents.' : 'Waiting for a Tailscale network.'
    const id = network?.id
    if (id) {
      label = 'Allow tailnet'
      action = () => run(async () => {
        const result = await window.adfApi.allowNetwork(id)
        if (!result.ok) throw new Error(result.error)
        return refresh()
      })
    }
  } else if (status.state !== 'on') help = status.message
  else if (!supportsPrivateServe(ts.serveCommand)) help = 'Update and restart the local server to verify a private Studio link.'
  else if (ts.serve === 'off') {
    label = 'Enable HTTPS'
    canEnable = true
  } else if (!url) help = 'Check Tailscale Serve and HTTPS on this computer, then refresh.'

  return <SectionRow>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="min-w-0 flex-1 basis-48">
        <div className="flex items-center gap-2 font-medium">Tailscale {url && <StateDot tone="ok">Private HTTPS</StateDot>}</div>
        {url ? <p className="mt-1 select-all break-all font-mono text-[var(--adf-ui-text-muted)]">{url}</p>
          : <p className="mt-1 text-[var(--adf-ui-text-muted)]">{help}</p>}
      </div>
      {url ? <div className="flex flex-wrap gap-2">
        <Button size="compact" onClick={() => void copy()}>{copied === url ? 'Copied' : 'Copy link'}</Button>
        <Button size="compact" variant="primary" onClick={() => setShowPhone(true)}>Pair phone</Button>
      </div> : <Button size="compact" disabled={busy || (canEnable && !port)} onClick={() => void (canEnable ? enable() : action())}>{pending ? 'Checking…' : label}</Button>}
    </div>
    {(canEnable || url) && <details key={url ?? 'new'} className="mt-2">
      <summary className="cursor-pointer text-[var(--adf-ui-text-muted)]">{url ? 'Change HTTPS port' : 'HTTPS port · ' + portText}</summary>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-2">HTTPS port
          <TextInput className="w-24" inputMode="numeric" value={portText} disabled={busy}
            aria-invalid={!port} onChange={e => setDraft(e.target.value)} />
        </label>
        <Button size="compact" variant="ghost" disabled={busy || port === DEFAULT_STUDIO_HTTPS_PORT}
          onClick={() => setDraft(String(DEFAULT_STUDIO_HTTPS_PORT))}>Use default ({DEFAULT_STUDIO_HTTPS_PORT})</Button>
        {url && <Button size="compact" disabled={busy || !port || port === httpsPortOf(url)} onClick={() => void enable()}>Apply port</Button>}
      </div>
      {!port && <p role="alert" className="mt-1 text-[var(--adf-ui-danger)]">Enter a port from 1 to 65535.</p>}
      {url && <p className="mt-1 text-[var(--adf-ui-text-muted)]">A new address requires pairing again and updating the Home Screen icon.</p>}
    </details>}
    {url && <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[var(--adf-ui-text-muted)]">
      <span>Open on a device connected to your tailnet.</span>
      <Button size="compact" variant="ghost" disabled={busy} onClick={() => void run(() => window.adfApi.setRemoteTailscaleServe(false))}>Disable HTTPS</Button>
    </div>}
    {(error || view.error) && <p className="mt-1 text-[var(--adf-ui-danger)]" role="alert">{error || view.error}</p>}
    {showPhone && url && <PhoneSetup key={url} url={url} status={status} access={access} onClose={() => setShowPhone(false)} />}
  </SectionRow>
}

function PhoneSetup({ url, status, access, onClose }: { url: string; status: RemoteAccessStatus; access: Access; onClose: () => void }) {
  const [qr, setQr] = useState('')
  const [now, setNow] = useState(Date.now)
  const opened = useRef(false)
  const before = useRef(new Set(status.devices.map(device => device.id)))
  const paired = status.devices.find(device => device.origin === 'paired' && !before.current.has(device.id))
  const pairing = status.pairing
  useEffect(() => {
    let live = true
    void import('qrcode').then(({ default: code }) => code.toDataURL(url, { width: 200, margin: 4 }))
      .then(image => { if (live) setQr(image) }).catch(() => { /* URL remains selectable */ })
    return () => {
      live = false
      if (opened.current) void window.adfApi.leaveRemoteShare().catch(() => {})
    }
  }, [url])
  useEffect(() => {
    if (!pairing) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [pairing])
  return <Dialog open title="Pair phone" onClose={onClose}>
    <div className="space-y-3 text-center text-[13px]">
      {paired ? <p role="status">{paired.label} is paired. In Studio, open Alerts → Notification settings to enable push notifications.</p> : <>
        <p>Connect your phone to Tailscale, then scan this code to open Studio.</p>
        {qr && <img src={qr} alt="QR code for the private Studio link" className="mx-auto size-44 rounded-lg" />}
        <p className="select-all break-all font-mono text-xs">{url}</p>
        <p>On iPhone, use Safari’s Share → Add to Home Screen. Open Studio from its icon before requesting the pairing code.</p>
        {pairing && Date.parse(pairing.expiresAt) > now
          ? <PairingCodePanel pairing={pairing} fingerprint={status.fingerprint} now={now} />
          : <Button variant="primary" disabled={access.busy} onClick={() => {
            opened.current = true
            void access.act(() => window.adfApi.openRemotePairing())
          }}>{opened.current ? 'Renew pairing code' : 'Show pairing code'}</Button>}
        <p className="text-xs text-[var(--adf-ui-text-muted)]">Enter the code on your phone and approve the request here. Paired devices have full control of your agents.</p>
      </>}
      {access.message?.kind === 'error' && <p role="alert">{access.message.text}</p>}
      <Button onClick={onClose}>Done</Button>
    </div>
  </Dialog>
}
