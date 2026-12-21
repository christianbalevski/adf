/**
 * The local Tailscale client, read through its CLI (docs/design/remote-access.md
 * §3.3, §5.7): which addresses are this machine's tailnet addresses, its
 * MagicDNS name, whether `tailscale serve` forwards https to the daemon, and
 * a peer's login (`whois`). Nothing here changes Tailscale's configuration
 * except setServe, which the owner confirms first (management route).
 */

import { defaultExec, type Exec } from './network-category'
import { DEFAULT_STUDIO_HTTPS_PORT, httpsPortOf, serveArgs, validHttpsPort } from '../../../shared/utils/tailscale-serve'

const CANDIDATES = process.platform === 'win32'
  ? ['tailscale', 'C:\\Program Files\\Tailscale\\tailscale.exe']
  : ['tailscale', '/opt/homebrew/bin/tailscale', '/usr/local/bin/tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale']

/** A missing binary is looked for again after this long. */
const ABSENT_RECHECK_MS = 5 * 60_000

export interface TailscaleSelf {
  state: 'absent' | 'stopped' | 'running'
  ips: string[]
  /** MagicDNS FQDN without the trailing dot, or null. */
  dnsName: string | null
  /** The tailnet's name (`CurrentTailnet.Name`, else the MagicDNS suffix): the tailnet network's identity for consent. */
  tailnet?: string | null
}

/** The tailnet name of a self view: its own, else the MagicDNS suffix of its name. */
export function tailnetNameOf(self: TailscaleSelf): string | null {
  if (self.state !== 'running') return null
  if (self.tailnet) return self.tailnet
  const dns = self.dnsName?.toLowerCase() ?? ''
  return dns.includes('.') ? dns.slice(dns.indexOf('.') + 1) : null
}

export interface TailscaleServe {
  serve: 'on' | 'off' | 'unknown'
  httpsUrl: string | null
}

/** `tailscale status --json` → state, `Self.TailscaleIPs`, `Self.DNSName`. */
export function parseTailscaleStatus(json: string): TailscaleSelf {
  const status = JSON.parse(json) as { BackendState?: unknown; MagicDNSSuffix?: unknown; CurrentTailnet?: { Name?: unknown; MagicDNSSuffix?: unknown }; Self?: { TailscaleIPs?: unknown; DNSName?: unknown } }
  const running = status.BackendState === 'Running'
  const ips = Array.isArray(status.Self?.TailscaleIPs) ? status.Self.TailscaleIPs.filter((ip): ip is string => typeof ip === 'string').map(ip => ip.toLowerCase()) : []
  const dns = typeof status.Self?.DNSName === 'string' ? status.Self.DNSName.replace(/\.$/, '') : ''
  const name = [status.CurrentTailnet?.Name, status.CurrentTailnet?.MagicDNSSuffix, status.MagicDNSSuffix].find((v): v is string => typeof v === 'string' && v.length > 0)
  return { state: running ? 'running' : 'stopped', ips: running ? ips : [], dnsName: running && dns ? dns : null, tailnet: running && name ? name.replace(/\.$/, '').toLowerCase() : null }
}

interface ServeConfig {
  TCP?: Record<string, { HTTPS?: boolean }>
  Web?: Record<string, { Handlers?: Record<string, { Proxy?: unknown }> }>
  AllowFunnel?: Record<string, boolean>
  Foreground?: Record<string, ServeConfig>
}

function portUsed(config: ServeConfig, port: string): boolean {
  const matches = (key: string) => key.endsWith(':' + port)
  return !!config.TCP?.[port] || Object.keys(config.Web ?? {}).some(matches) ||
    Object.keys(config.AllowFunnel ?? {}).some(key => matches(key) && config.AllowFunnel?.[key]) ||
    Object.values(config.Foreground ?? {}).some(child => portUsed(child, port))
}

// Studio needs both /studio/ and /web/. A path-only handler or a Funnel
// endpoint must never be presented as a private Studio URL.
function privateOrigins(status: ServeConfig, port: number): string[] {
  const origins: string[] = []
  for (const [hostPort, web] of Object.entries(status.Web ?? {})) {
    const match = /^([a-z0-9.-]+\.ts\.net):([1-9]\d{0,4})$/i.exec(hostPort)
    if (!match || Number(match[2]) > 65535) continue
    const [, host, p] = match
    if (status.TCP?.[p]?.HTTPS !== true || status.AllowFunnel?.[hostPort]) continue
    if (Object.keys(status.Web ?? {}).filter(key => key.endsWith(':' + p)).length !== 1 ||
        Object.values(status.Foreground ?? {}).some(child => portUsed(child, p))) continue
    const proxy = web.Handlers?.['/']?.Proxy
    if (typeof proxy !== 'string' || Object.keys(web.Handlers ?? {}).length !== 1) continue
    const target = proxy.replace(/^http:\/\//, '').replace(/\/$/, '')
    if (target !== '127.0.0.1:' + port && target !== 'localhost:' + port) continue
    origins.push('https://' + (p === '443' ? host : hostPort))
  }
  return origins
}

export function parseServeStatus(json: string, port: number): TailscaleServe {
  const [httpsUrl] = privateOrigins(JSON.parse(json.trim() || '{}') ?? {}, port)
  return httpsUrl ? { serve: 'on', httpsUrl } : { serve: 'off', httpsUrl: null }
}

/**
 * This computer's own view of its tailnet (re-review 3): whether Tailscale
 * runs, the tailnet's MagicDNS suffix, and its peers' addresses and names.
 * The only basis for trusting an address a paired host lists.
 */
export interface TailnetView {
  running: boolean
  /** MagicDNS suffix, e.g. `tail1234.ts.net`, lower case; null when unknown. */
  suffix: string | null
  peerIps: Set<string>
  /** Peers' MagicDNS names, lower case, without the trailing dot. */
  peerNames: Set<string>
}

export const NO_TAILNET: TailnetView = { running: false, suffix: null, peerIps: new Set(), peerNames: new Set() }

/** `tailscale status --json` → the view. */
export function parseTailnetView(json: string): TailnetView {
  const status = JSON.parse(json) as {
    BackendState?: unknown
    MagicDNSSuffix?: unknown
    CurrentTailnet?: { MagicDNSSuffix?: unknown }
    Self?: { DNSName?: unknown }
    Peer?: Record<string, { TailscaleIPs?: unknown; DNSName?: unknown }>
  }
  if (status.BackendState !== 'Running') return NO_TAILNET
  const clean = (v: unknown) => (typeof v === 'string' && v ? v.replace(/\.$/, '').toLowerCase() : null)
  const selfName = clean(status.Self?.DNSName)
  const suffix = clean(status.MagicDNSSuffix) ?? clean(status.CurrentTailnet?.MagicDNSSuffix) ?? (selfName && selfName.includes('.') ? selfName.slice(selfName.indexOf('.') + 1) : null)
  const peerIps = new Set<string>()
  const peerNames = new Set<string>()
  for (const p of Object.values(status.Peer ?? {})) {
    for (const ip of Array.isArray(p.TailscaleIPs) ? p.TailscaleIPs : []) if (typeof ip === 'string') peerIps.add(ip.toLowerCase())
    const name = clean(p.DNSName)
    if (name) peerNames.add(name)
  }
  return { running: true, suffix, peerIps, peerNames }
}

/**
 * A URL a paired host listed that this computer may switch to (re-review 3):
 * http to one of its Tailscale peers' addresses, or https to a name in its
 * own tailnet (MagicDNS suffix) or a peer's name. Never without Tailscale.
 */
export function tailnetUrlAllowed(raw: string, view: TailnetView): boolean {
  if (!view.running) return false
  let u: URL
  try { u = new URL(raw) } catch { return false }
  if (u.username || u.password) return false
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (u.protocol === 'http:') return view.peerIps.has(host)
  if (u.protocol !== 'https:') return false
  return view.peerNames.has(host) || (!!view.suffix && /\.ts\.net$/.test(view.suffix) && host.endsWith(`.${view.suffix}`))
}

export class TailscaleClient {
  private bin: string | null | undefined
  private absentUntil = 0

  constructor(private readonly exec: Exec = defaultExec, private readonly now: () => number = Date.now) {}

  private async run(args: string[], timeoutMs = 5_000): Promise<string | null> {
    if (this.bin === null && this.now() < this.absentUntil) return null
    if (this.bin) return await this.exec(this.bin, args, { timeoutMs })
    for (const candidate of CANDIDATES) {
      try {
        const out = await this.exec(candidate, args, { timeoutMs })
        this.bin = candidate
        return out
      } catch (err) {
        // ENOENT: try the next candidate. Anything else: the binary exists and failed.
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          this.bin = candidate
          throw err
        }
      }
    }
    this.bin = null
    this.absentUntil = this.now() + ABSENT_RECHECK_MS
    return null
  }

  get command(): string | null {
    return this.bin ?? null
  }

  async self(): Promise<TailscaleSelf> {
    try {
      const out = await this.run(['status', '--json'])
      return out === null ? { state: 'absent', ips: [], dnsName: null } : parseTailscaleStatus(out)
    } catch {
      // Installed but not running or logged out: `status` exits non-zero.
      return { state: 'stopped', ips: [], dnsName: null }
    }
  }

  async serveStatus(port: number): Promise<TailscaleServe> {
    try {
      const out = await this.run(['serve', 'status', '--json'])
      return out === null ? { serve: 'unknown', httpsUrl: null } : parseServeStatus(out, port)
    } catch {
      return { serve: 'unknown', httpsUrl: null }
    }
  }

  serveCommand(port: number, enabled: boolean, currentUrl?: string | null, httpsPort?: number): string[] {
    if (enabled) return serveArgs(port, httpsPort)
    return ['serve', '--https=' + (currentUrl ? httpsPortOf(currentUrl) : DEFAULT_STUDIO_HTTPS_PORT), 'off']
  }

  private async readConfig(): Promise<ServeConfig> {
    const json = await this.run(['serve', 'status', '--json'])
    if (!json?.trim()) throw new Error('Could not check the current Tailscale Serve configuration.')
    const config = JSON.parse(json) ?? {}
    if (typeof config !== 'object' || Array.isArray(config)) throw new Error('Unrecognized Tailscale Serve configuration.')
    return config
  }

  private changing = false

  /** Tailscale persists the active port. Omission reuses a private origin if present. */
  async setServe(port: number, enabled: boolean, httpsPort?: number): Promise<string> {
    if (this.changing) throw new Error('Another Tailscale change is still in progress.')
    if (httpsPort !== undefined && (!enabled || !validHttpsPort(httpsPort))) throw new Error('Invalid HTTPS port.')
    this.changing = true
    try {
      const config = await this.readConfig()
      const [current, other] = privateOrigins(config, port)
      if (other) throw new Error('Several private routes point to this daemon. Select the route with the Tailscale CLI.')
      if (!enabled) {
        if (!current) return 'Tailscale Serve does not forward to this daemon. Nothing changed.'
        return await this.change(this.serveCommand(port, false, current))
      }
      if (current && (httpsPort === undefined || httpsPortOf(current) === httpsPort)) return 'Tailscale HTTPS is already enabled.'
      const target = httpsPort ?? DEFAULT_STUDIO_HTTPS_PORT
      if (portUsed(config, String(target))) throw new Error(`Tailscale port ${target} is already in use. The existing routes were left unchanged.`)
      const output = await this.change(serveArgs(port, target))
      if (!current) return output

      // Verify both ends of the move before retiring the previous route.
      const routes = privateOrigins(await this.readConfig(), port)
      const next = new URL(current)
      next.port = String(target)
      if (!routes.includes(next.origin) || !routes.includes(current)) {
        throw new Error('The Tailscale routes changed during setup. No route was removed. Check tailscale serve status.')
      }
      try { await this.change(this.serveCommand(port, false, current)) }
      catch { throw new Error(`The new link is enabled, but the old route at ${current} could not be removed. Check tailscale serve status.`) }
      return output
    } finally {
      this.changing = false
    }
  }

  private async change(args: string[]): Promise<string> {
    const out = await this.run(args, 20_000)
    if (out === null) throw new Error('Tailscale is not installed on this computer.')
    return out.trim()
  }

  /** This computer's tailnet: suffix and peers (NO_TAILNET without a running Tailscale). */
  async tailnetView(): Promise<TailnetView> {
    try {
      const out = await this.run(['status', '--json'])
      return out === null ? NO_TAILNET : parseTailnetView(out)
    } catch {
      return NO_TAILNET
    }
  }

  /** The Tailscale login of a tailnet peer, or null. */
  async whois(address: string): Promise<string | null> {
    try {
      const out = await this.run(['whois', '--json', address])
      if (!out) return null
      const parsed = JSON.parse(out) as { UserProfile?: { LoginName?: unknown } }
      return typeof parsed.UserProfile?.LoginName === 'string' ? parsed.UserProfile.LoginName : null
    } catch {
      return null
    }
  }
}
