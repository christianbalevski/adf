import type { HostBindingDetail } from '../utils/host-stream-bindings'

/** One declared stream binding that runs a program on the runtime's computer (GET /host-bindings). */
export interface HostBindingRow {
  agentId: string
  agentName: string
  filePath: string
  bindingId: string
  /** The entry is damaged: `reason` says how. It never runs and cannot be allowed. `bindingId` is its place in the list when it has no id. */
  unreadable?: true
  /** The owner's switch is on for the binding as it is now. */
  allowed: boolean
  /** It was on, and the binding changed since: off again. */
  changed: boolean
  /** The agent file asks for host processes (`stream_bind.host_process_bind`); without it none starts. */
  requested: boolean
  status: 'running' | 'waiting' | 'ended' | 'agent_stopped'
  /** Why it is not running, when known. */
  reason?: string
  /** What it runs, where the data goes, and warnings: whole, with invisible characters written out. Environment values are hidden where the name looks like a secret. */
  details: HostBindingDetail[]
  /** The environment values in full, cleaned; only when asked for (`environment=true`). */
  environment?: HostBindingDetail[]
  /** Names this exact content in this file; switching on needs it. Changes when the binding changes or the runtime restarts. */
  revision: string | null
}

/** An agent file whose bindings could not be read. */
export interface UncheckedAgentFile {
  filePath: string
  reason: string
}

export interface HostBindingList {
  bindings: HostBindingRow[]
  unchecked: UncheckedAgentFile[]
}

export interface HostBindingChange {
  agentId: string
  filePath: string
  bindingId: string
  allowed: boolean
  /** Required to switch on. */
  revision?: string
}
