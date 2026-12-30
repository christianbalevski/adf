import { useEffect, useState } from 'react'
import * as waitingNs from '../../../shared/local-models/waiting'
import * as typesNs from '../../../shared/types/local-models.types'
import type { DaemonClient } from '../api/client'
import { cjs } from '../interop'

const { waitingText } = cjs(waitingNs)
const { LOCAL_PROVIDER_ID } = cjs(typesNs)

const POLL_MS = 1000

/** What a running turn on a local model waits for: the engine, the model, or the reading of the prompt. */
export function useLocalWait(client: DaemonClient, model: { provider?: string; model_id?: string } | undefined, running: boolean): string | null {
  const [text, setText] = useState<string | null>(null)
  const id = model?.provider === LOCAL_PROVIDER_ID ? model.model_id : undefined
  useEffect(() => {
    if (!running || !id) return
    let live = true
    let reading = false
    const read = () => {
      if (reading) return
      reading = true
      client.localModels('state').then(
        state => { if (live) setText(waitingText(state, id)) },
        () => { if (live) setText(null) },
      ).finally(() => { reading = false })
    }
    read()
    const timer = setInterval(read, POLL_MS)
    return () => { live = false; clearInterval(timer); setText(null) }
  }, [client, id, running])
  return text
}
