import { existsSync, readFileSync } from 'node:fs'
import { createHmac } from 'node:crypto'
import { z } from 'zod'
import type { PushSubscription, VapidKeys } from 'web-push'
import type { NotificationsSnapshot, PendingNotification } from '../../../shared/types/ipc.types'
import { PUSH_CHOICE_FOR, type BrowserPushStatus, type PushChoices } from '../../../shared/push-alerts'
import { newFinished, seedFinished } from '../../../shared/utils/finished-notices'
import { notificationBody, notificationTitle, summaryTitle } from '../../runtime/native-notifier'
import { writeSecretFileAtomic } from '../../utils/secret-write'

// The endpoint is browser input. Never turn it into an arbitrary daemon HTTP
// request. Use exact HTTPS origins and the push providers' delivery paths.
const subscriptionSchema = z.object({
  endpoint: z.string().max(2048).refine(value => {
    try {
      const url = new URL(value)
      if (url.href !== value || url.username || url.password || url.hash || url.search) return false
      return (url.origin === 'https://web.push.apple.com' && /^\/[A-Za-z0-9_=-]+$/.test(url.pathname))
        || (url.origin === 'https://fcm.googleapis.com' && url.pathname.startsWith('/fcm/send/'))
        || (url.origin === 'https://updates.push.services.mozilla.com' && url.pathname.startsWith('/wpush/'))
    } catch { return false }
  }),
  keys: z.object({
    p256dh: z.string().regex(/^B[A-Za-z0-9_-]{86}$/),
    auth: z.string().regex(/^[A-Za-z0-9_-]{22}$/),
  }),
})
const recordSchema = z.object({
  deviceId: z.string(), expires: z.number(), origin: z.string().url(), subscription: subscriptionSchema,
  // Files up to 0.9 have no approvals or questions, and one `finished` for both alerts and the bell.
  approvals: z.boolean().default(true), questions: z.boolean().default(true),
  finished: z.boolean(), previews: z.boolean(), finishedInBell: z.boolean().optional(),
}).transform(record => ({ ...record, finishedInBell: record.finishedInBell ?? record.finished }))
type Registration = z.infer<typeof recordSchema>

const DEFAULT_CHOICES: PushChoices = { approvals: true, questions: true, finished: true, previews: false }
const choicesSchema = z.object({
  approvals: z.boolean(), questions: z.boolean(), finished: z.boolean(), previews: z.boolean(),
}).partial().strict()
const choicesOf = ({ approvals, questions, finished, previews }: PushChoices): PushChoices => ({ approvals, questions, finished, previews })

// A new turn replaces this agent's previous history row. Bind a stable,
// opaque destination to the subscription, never a file path in the URL.
function finishedTarget(record: Registration, filePath: string): string {
  return 'finished_' + createHmac('sha256', record.subscription.keys.auth)
    .update(filePath).digest('base64url').slice(0, 22)
}

const stateSchema = z.object({
  keys: z.object({ publicKey: z.string(), privateKey: z.string() }),
  registrations: z.array(recordSchema),
})

async function deliver(subscription: PushSubscription, payload: string, keys: VapidKeys): Promise<void> {
  const { sendNotification } = await import('web-push')
  await sendNotification(subscription, payload, {
    timeout: 10_000, TTL: 300, urgency: 'high',
    vapidDetails: { ...keys, subject: 'https://github.com/christianbalevski/adf' },
  })
}

export interface PushOptions {
  path: string
  enabled(): boolean
  deviceExpiry(deviceId: string): number | null
  hub: {
    fullSnapshot(): NotificationsSnapshot
    historySnapshot(): NotificationsSnapshot['history']
    subscribe(listener: (snapshot: NotificationsSnapshot) => void): () => void
  }
  send?: typeof deliver
}

/** One subscription per host-approved browser. Independent of tab and
 * eight-hour session lifetimes. No device token or agent data on disk. */
export class BrowserPush {
  private keys?: VapidKeys
  private registrations: Registration[] = []
  private pending = new Set<string>()
  private listeningSince = 0
  private finished = new Set<string>()
  private unsubscribe?: () => void
  private broken = false

  constructor(private readonly options: PushOptions) {
    if (!existsSync(options.path)) return
    try {
      const data = stateSchema.parse(JSON.parse(readFileSync(options.path, 'utf8')))
      this.keys = data.keys
      this.registrations = data.registrations
      if (this.registrations.length) this.listen()
    } catch {
      this.broken = true
      console.warn('[Studio] Could not read browser push settings. Notifications are paused.')
    }
  }

  private listen(): void {
    if (this.unsubscribe) return
    this.listeningSince = Date.now()
    const initial = this.options.hub.fullSnapshot()
    this.pending = new Set(initial.pending.map(item => item.id))
    seedFinished(initial.history, this.finished)
    this.unsubscribe = this.options.hub.subscribe(snapshot => this.publish(snapshot))
  }

  close(): void {
    this.unsubscribe?.()
    this.unsubscribe = undefined
  }

  private save(registrations: Registration[]): void {
    writeSecretFileAtomic(this.options.path, JSON.stringify({ keys: this.keys, registrations }))
    this.registrations = registrations
    if (registrations.length) this.listen()
    else this.close()
  }

  preferences(deviceId: string | null): Record<string, boolean> {
    const record = this.registrations.find(item => item.deviceId === deviceId)
    return record ? { finishedNotificationsEnabled: record.finishedInBell } : {}
  }

  setFinishedInBell(deviceId: string, finishedInBell: boolean): void {
    const record = this.registrations.find(item => item.deviceId === deviceId)
    if (record && record.finishedInBell !== finishedInBell) this.update(record, { finishedInBell })
  }

  private update(record: Registration, changes: Partial<Registration>): void {
    this.save(this.registrations.map(item => item === record ? { ...item, ...changes } : item))
  }

  remove(deviceId: string): void {
    if (!this.registrations.some(item => item.deviceId === deviceId)) return
    // Stop in memory even if a disk failure prevents persisting sign-out.
    this.registrations = this.registrations.filter(item => item.deviceId !== deviceId)
    this.save(this.registrations)
  }

  async configure(deviceId: string, origin: string, action: unknown, value: unknown, finishedInBell: boolean, authorized: () => boolean): Promise<BrowserPushStatus | { filePath: string } | null> {
    if (this.broken) throw new Error('The host could not read notification settings.')
    const expires = this.options.deviceExpiry(deviceId)
    if (!expires || expires <= Date.now() || !this.options.enabled()) throw new Error('Pair this device again to enable notifications.')
    if (!this.keys) {
      const { generateVAPIDKeys } = await import('web-push')
      if (!authorized()) throw new Error('Your Studio session expired.')
      this.keys ??= generateVAPIDKeys()
    }
    const current = this.registrations.find(item => item.deviceId === deviceId)
    if (action === 'resolve') {
      if (!current || current.origin !== origin || typeof value !== 'string' || !/^finished_[\w-]{22}$/.test(value)) return null
      const row = this.options.hub.historySnapshot().find(item =>
        item.kind === 'finished' && finishedTarget(current, item.filePath) === value)
      return row ? { filePath: row.filePath } : null
    }
    if (action === 'disable') this.remove(deviceId)
    else if (action === 'enable') {
      const parsed = subscriptionSchema.safeParse(value)
      if (!parsed.success) throw new Error('This push service is not supported.')
      const subscription = parsed.data
      const others = this.registrations.filter(item => item.deviceId !== deviceId && item.expires > Date.now()
        && item.subscription.endpoint !== subscription.endpoint)
      this.save([...others, { deviceId, origin, subscription, expires, finishedInBell, ...choicesOf(current ?? DEFAULT_CHOICES) }])
    } else if (action === 'choose') {
      const choices = choicesSchema.safeParse(value)
      if (!current || !choices.success) throw new Error('Invalid notification settings.')
      this.update(current, choices.data)
    } else if (action !== 'status') throw new Error('Invalid notification settings.')
    const saved = this.registrations.find(item => item.deviceId === deviceId)
    return { publicKey: this.keys.publicKey, enabled: !!saved, ...choicesOf(saved ?? DEFAULT_CHOICES) }
  }

  private publish(snapshot: NotificationsSnapshot): void {
    const arrivals = snapshot.pending.filter(entry => !this.pending.has(entry.id))
    this.pending = new Set(snapshot.pending.map(entry => entry.id))
    // Persistence restores history after the daemon acquires the port.
    // A recently restored receipt is not a new turn.
    const finished = newFinished(snapshot.history, this.finished, Date.now())
      .filter(entry => entry.resolvedAt >= this.listeningSince)
    if ((!arrivals.length && !finished.length) || !this.options.enabled()) return
    for (const record of this.registrations) {
      if (record.expires <= Date.now() || !this.options.deviceExpiry(record.deviceId)) {
        this.forget(record)
        continue
      }
      const entries = [...arrivals, ...finished].filter(entry => record[PUSH_CHOICE_FOR[entry.kind]])
      if (entries.length) void this.notify(record, entries, snapshot.pending.length)
    }
  }

  private forget(record: Registration): void {
    if (!this.registrations.includes(record)) return
    try { this.remove(record.deviceId) } catch { console.warn('[Studio] Could not remove expired push subscription.') }
  }

  private async notify(record: Registration, entries: PendingNotification[], count: number): Promise<void> {
    const first = entries[0]
    const title = entries.length > 1 ? summaryTitle(entries) : record.previews ? notificationTitle(first) : 'ADF Studio'
    const body = entries.length > 1 ? 'Open Studio to review notifications.' : record.previews
      ? notificationBody(first) : first.kind === 'ask' ? 'An agent has a question.'
        : first.kind === 'approval' ? 'An agent needs your approval.' : 'An agent finished a turn.'
    const target = entries.length === 1 && first.kind === 'finished' ? finishedTarget(record, first.filePath) : 'notifications'
    const notification = {
      title: title.slice(0, 100), body: body.slice(0, 240), app_badge: String(count),
      navigate: record.origin + '/studio/#' + target,
      ...(target === 'notifications' ? {} : { data: { target } }),
    }
    try {
      await (this.options.send ?? deliver)(record.subscription, JSON.stringify({ web_push: 8030, notification }), this.keys!)
    } catch (error) {
      const status = (error as { statusCode?: number }).statusCode
      if (status === 404 || status === 410) this.forget(record)
      // Push errors can include the endpoint (a capability URL). Never log it.
      else console.warn('[Studio] Browser push failed', status ?? 'unavailable')
    }
  }
}
