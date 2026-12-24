/**
 * The question before a compute setting moves the place where agents run
 * their commands when they name no target: every agent, the old and the new
 * place, as `adf compute settings` and `adf compute forget` ask it. Every
 * writer in Studio goes through writeSettings (settings-save.tsx), which
 * calls reviewCompute.
 */
import { create } from 'zustand'
import type { ComputeInventory } from '../../../shared/types/compute.types'
import { agentCompute, describeDefaultChanges, hostRefusal, movesToHost, removedTargets, settingsChanges, type PlaceSettings } from '../../../shared/utils/compute-defaults'
import { intersectNetwork } from '../../../shared/utils/agent-network'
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
    const restore = edit?.rule.mode === 'inherit' && !!agent?.savedNetwork && !agent.templateNetwork
    // Restoring a saved host default requires an explicit choice in the dialog.
    const restoreHost = restore && changes.some(movesToHost) && !patch.executionTargets && !patch.policy
    const refused = !restoreHost && patch.hostAccessEnabled !== true && hostRefusal(changes, undefined, quoted)
    if (refused) return `${refused} Choose another default environment for ${changes.filter(movesToHost).length === 1 ? 'this agent' : 'these agents'} first.\n${describeDefaultChanges(changes, quoted)}`
    let network = ''
    if (agent && edit) {
      const before = intersectNetwork(agent.templateNetwork, agent.savedNetwork)
      const after = intersectNetwork(agent.templateNetwork, edit.rule.mode === 'inherit' ? undefined : edit.rule)
      if (restore) {
        network = `After restart, ${quoted(agent.name)} will use the runtime’s network defaults and regain access to its saved compute targets.`
        if (stored.hostAccessEnabled && agentCompute(agent).host_access) network += ' The saved host access grant will apply again.'
      } else if (after?.mode === 'allowlist' && before && after.domains.some(d => before.mode === 'offline' || !before.domains.includes(d))) {
        network = `After restart, ${quoted(agent.name)} can visit ${after.domains.join(', ')}.`
      } else if (changes.length) {
        network = 'The new network limit takes effect after restart.'
      }
    }
    const text = [network, changes.length > 0 && describeDefaultChanges(changes, quoted), failed ?? unchecked].filter(Boolean).join('\n')
    if (!text || text === answered) return null
    const removed = removedTargets(stored, patch, quoted)
    const title = restore ? 'Restore saved access?' : network ? 'Change network access?' : 'Change where commands run'
    if (!await ask({
      title: removed.length > 0 ? 'Remove compute target' : title,
      body: <span className="whitespace-pre-line break-words">{removed.length > 0 ? `This removes ${removed.join(', ')}.\n${text}` : text}</span>,
      confirmLabel: removed.length > 0 ? 'Remove target' : restoreHost ? 'Restore host default' : restore ? 'Restore access' : 'Save',
      danger: true,
    })) return 'You canceled the change.'
    answered = text
  }
}
