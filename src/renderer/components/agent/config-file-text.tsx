/**
 * Text of an .adf file in the config form. An imported file is untrusted, and
 * its form is open before its review is accepted.
 */
import { useState } from 'react'
import type { McpServerConfig, StreamBindEndpoint } from '../../../shared/types/adf-v02.types'
import { isSecretEnv } from '../../../shared/utils/mcp-host-env'
import { programFacts, serverCommand, serverVariables } from '../../../shared/utils/review-mcp'
import { cleanText, shownCommand } from '../../../shared/utils/review-text'

/** Under an input: its text without the characters that hide or reorder it. Nothing when it has none. */
export function HiddenTextNote({ value }: { value: string | undefined }) {
  const text = (value ?? '').replace(/\s+/g, ' ')
  const clean = cleanText(text)
  if (clean === text) return null
  return (
    <p className="mt-0.5 text-[10px] text-amber-700 dark:text-amber-400">
      This has characters that hide or reorder text. Without them:{' '}
      <code className="font-mono [overflow-wrap:anywhere]">{clean}</code>
    </p>
  )
}

const hidden = (value: unknown): string => `(hidden, ${String(value).length} characters)`

/** A side of a stream binding for the form: a secret variable keeps its name only, as in the import review. */
export function shownEndpoint<T extends StreamBindEndpoint>(endpoint: T): T {
  if (endpoint?.kind !== 'process' || !endpoint.env || typeof endpoint.env !== 'object') return endpoint
  return { ...endpoint, env: Object.fromEntries(Object.entries(endpoint.env).map(([name, value]) => [name, isSecretEnv(name) ? hidden(value) : value])) }
}

/** The side that was edited as `shownEndpoint` text, with the values it hid. Throws when one of them is under another name now. */
export function savedEndpoint<T extends StreamBindEndpoint>(edited: T, saved: StreamBindEndpoint): T {
  if (edited?.kind !== 'process' || !edited.env) return edited
  const before = saved?.kind === 'process' ? saved.env : undefined
  return {
    ...edited,
    env: Object.fromEntries(Object.entries(edited.env).map(([name, value]) => {
      if (isSecretEnv(name) && before && Object.hasOwn(before, name) && value === hidden(before[name])) return [name, before[name]]
      if (/^\(hidden, \d+ characters\)$/.test(value)) throw new Error(`Type the value of ${name}: a hidden value stays only with the name it had.`)
      return [name, value]
    })),
  }
}

/**
 * One side of a stream binding, as JSON. It is saved when the field is left.
 * What cannot be saved is said, and the text stays for the owner to correct.
 */
export function EndpointField<T extends StreamBindEndpoint>({ label, endpoint, onSave }: { label: string; endpoint: T; onSave: (endpoint: T) => void }) {
  const [problem, setProblem] = useState<string | null>(null)
  return (
    <div>
      <label className="block text-[10px] text-[var(--adf-ui-text-subtle)] mb-0.5">{label}</label>
      <textarea
        aria-label={label}
        defaultValue={JSON.stringify(shownEndpoint(endpoint), null, 2)}
        onBlur={(e) => {
          let edited: T
          try {
            edited = savedEndpoint(JSON.parse(e.target.value) as T, endpoint)
          } catch (err) {
            setProblem(err instanceof SyntaxError ? 'Not saved: this is not valid JSON.' : `Not saved. ${cleanText((err as Error).message)}`)
            return
          }
          setProblem(null)
          onSave(edited)
        }}
        className="w-full min-h-[96px] px-2 py-1 text-[11px] font-mono border border-neutral-300 dark:border-neutral-600 dark:bg-neutral-700 dark:text-neutral-100 rounded-md focus:outline-none focus:border-blue-400"
      />
      {problem && <p role="alert" className="mt-0.5 text-[10px] text-[var(--adf-ui-danger)] [overflow-wrap:anywhere]">{problem}</p>}
    </div>
  )
}

/** The command a stdio server starts, with its arguments and variables, whole: the import review can shorten them. */
export function ServerCommand({ server }: { server: McpServerConfig }) {
  const command = server.transport === 'http' ? undefined : serverCommand(server)
  if (!command) return null
  const facts = [{ label: 'Starts', ...shownCommand(command, true) }, ...programFacts({ env: serverVariables(server) }, true)]
  return (
    <div className="max-h-40 overflow-y-auto text-[10px] text-[var(--adf-ui-text-subtle)]">
      {facts.map(({ label, text }, i) => <p key={i}>{label}: <code className="font-mono [overflow-wrap:anywhere]">{text}</code></p>)}
    </div>
  )
}
