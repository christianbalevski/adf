/**
 * The question before a compute setting moves the place where agents run
 * their commands when they name no target: every agent, the old and the new
 * place, as `adf compute settings` and `adf compute forget` ask it. Every
 * writer in Studio goes through writeSettings (settings-save.tsx), which
 * calls reviewCompute.
 */
import { create } from 'zustand'
import type { ComputeInventory } from '../../../shared/types/compute.types'
import { describeDefaultChanges, hostRefusal, movesToHost, networkChange, removedTargets, settingsChanges, type PlaceSettings } from '../../../shared/utils/compute-defaults'
import { POLICY_DEFAULTS } from '../../../shared/utils/compute-policy'
import { quoted } from '../../../shared/utils/compute-target'
import { ConfirmDialog, type ConfirmOptions } from '../common/ConfirmDialog'
import { saveErrorMessage } from '../providers/provider-save'

/** What the check reads of an adfApi surface. */
export interface ComputeReviewSource {
  getSettings?: () => Promise<{ compute?: PlaceSettings }>
  computeListContainers?: (inventory?: boolean) => Promise<ComputeInventory>
}

interface Question {
  options: ConfirmOptions
  answer: (confirmed: boolean) => void
}

const useQuestions = create<{ open: Question[] }>(() => ({ open: [] }))

function ask(options: ConfirmOptions): Promise<boolean> {
  return new Promise((resolve) => {
    const question: Question = {
      options,
      answer: (confirmed) => {
        useQuestions.setState(({ open }) => ({ open: open.filter(q => q !== question) }))
        resolve(confirmed)
      },
    }
    useQuestions.setState(({ open }) => ({ open: [...open, question] }))
  })
}

/** Mounted once at the app root: a settings write can start on any page. */
export function ComputeReviewHost() {
  const question = useQuestions(s => s.open[0])
  return <ConfirmDialog options={question?.options ?? null} onAnswer={(confirmed) => question?.answer(confirmed)} />
}

const places = ({ executionTargets, hostAccessEnabled, policy }: PlaceSettings) =>
  JSON.stringify([executionTargets ?? [], !!hostAccessEnabled, policy?.workspace ?? POLICY_DEFAULTS.workspace])

async function agentsOf(api: ComputeReviewSource): Promise<{ found: ComputeInventory; failed?: string }> {
  try {
    const found = await api.computeListContainers!(true)
    if (found.agents) return { found }
    return { found, failed: 'The agents on this runtime could not be checked. They may be affected.' }
  } catch (err) {
    return { found: { containers: [] }, failed: `The agents on this runtime could not be checked (${saveErrorMessage(err)}). They may be affected.` }
  }
}

/** Null when `patch` may be saved, else the reason why not. */
export async function reviewCompute(patch: PlaceSettings, api: ComputeReviewSource): Promise<string | null> {
  const edit = patch.networkEdit
  if (!edit && !patch.executionTargets && !patch.policy && patch.hostAccessEnabled === undefined) return null
  if (!api.getSettings) return 'The runtime’s compute settings could not be read.'
  let first: string | undefined
  let answered: string | undefined
  // Agents and settings can change while the question is open. A yes covers only what it said.
  for (;;) {
    const stored = (await api.getSettings()).compute ?? {}
    first ??= places(stored)
    if (places(stored) !== first) return 'The runtime’s compute settings changed in the meantime.'
    if (!edit && places({ ...stored, ...patch, policy: { ...stored.policy, ...patch.policy } }) === first) return null
    const { found, failed } = await agentsOf(api)
    const { changes, unchecked } = settingsChanges(stored, patch, found)
    const agent = edit && found.agents?.find(a => a.id === edit.agentId)
    if (edit && !agent) return failed ?? 'The agent could not be checked. Refresh the agent list and try again.'
    const network = agent && edit && networkChange(agent, edit.rule, stored, quoted)
    // Going back to a saved host default is a choice of its own in the dialog.
    const restoreHost = !!network?.lifted && changes.some(movesToHost) && !patch.executionTargets && !patch.policy
    const refused = !restoreHost && patch.hostAccessEnabled !== true && hostRefusal(changes, undefined, quoted)
    if (refused) return `${refused} Choose another default environment for ${changes.filter(movesToHost).length === 1 ? 'this agent' : 'these agents'} first.\n${describeDefaultChanges(changes, quoted)}`
    const text = [network?.gain || (network && changes.length > 0 && 'The new network limit applies after the runtime restarts.'), changes.length > 0 && describeDefaultChanges(changes, quoted), network?.note, failed ?? unchecked].filter(Boolean).join('\n')
    if (!text || text === answered) return null
    const removed = removedTargets(stored, patch, quoted)
    const title = network?.lifted ? 'Lift the network limit?' : network ? 'Change the network limit?' : 'Change where commands run'
    if (!await ask({
      title: removed.length > 0 ? 'Remove compute target' : title,
      body: <span className="whitespace-pre-line break-words">{removed.length > 0 ? `This removes ${removed.join(', ')}.\n${text}` : text}</span>,
      confirmLabel: removed.length > 0 ? 'Remove target' : restoreHost ? 'Lift and use the host' : network?.lifted ? 'Lift limit' : 'Save',
      danger: true,
    })) return 'You canceled the change.'
    answered = text
  }
}
