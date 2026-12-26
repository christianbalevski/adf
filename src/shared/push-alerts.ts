/** What one device chose for its push alerts. The daemon keeps it per device. */
export interface PushChoices {
  approvals: boolean
  questions: boolean
  finished: boolean
  /** Agent names and message or tool previews in the alert. */
  previews: boolean
}

export interface BrowserPushStatus extends PushChoices {
  publicKey: string
  enabled: boolean
}
