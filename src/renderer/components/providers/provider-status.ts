export type ProviderTestStatus = 'ok' | 'failed' | 'offline' | 'unconfigured' | 'testing' | 'unknown'
/** A test status, or why the stored key is not there (provider-ready.ts shownStatus). */
export type ProviderShownStatus = ProviderTestStatus | 'key-missing' | 'key-unavailable'

export function providerDotClass(status?: ProviderShownStatus): string {
  switch (status) {
    case 'ok': return 'bg-green-500'
    case 'failed': return 'bg-red-500'
    case 'offline': return 'bg-neutral-400'
    case 'unconfigured':
    case 'key-missing':
    case 'key-unavailable': return 'bg-amber-400'
    case 'testing': return 'bg-neutral-400 animate-pulse'
    default: return 'bg-neutral-500/40'
  }
}

export function providerStatusLabel(status?: ProviderShownStatus): string {
  switch (status) {
    case 'ok': return 'Connected'
    case 'failed': return 'Connection failed'
    case 'offline': return 'Offline'
    case 'unconfigured': return 'Not configured'
    case 'key-missing': return 'API key missing'
    case 'key-unavailable': return "API key can't be read"
    case 'testing': return 'Testing…'
    default: return 'Not tested'
  }
}

export function generateProviderId(): string {
  return 'custom:' + Math.random().toString(36).slice(2, 8)
}
