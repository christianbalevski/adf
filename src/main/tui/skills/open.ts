// Opening /skills, kept apart from the catalog and install code so the slash
// command and palette load only this until the dialog opens.

import type { TuiStore } from '../state/store'

export const SKILLS_OVERLAY = 'skills'

export interface SkillsOverlayProps {
  agentId?: string
  /** Open "add": '' = browse the catalog; a name searches it; an https URL or a local path previews that package. */
  add?: string
  /** Open the preview of an installed skill. */
  skill?: string
}

type Store = Pick<TuiStore, 'actions' | 'getState'>

export function openSkills(store: Store, props: SkillsOverlayProps = {}): void {
  const state = store.getState()
  const agentId = props.agentId ?? state.selectedAgentId
  if (!agentId || !state.agents[agentId]) {
    store.actions.toast('Select an agent first (sidebar or /agent), or create one with /new', 'warn')
    return
  }
  store.actions.pushOverlay({ kind: SKILLS_OVERLAY, props: { ...props, agentId } })
}

/** Names seen per agent (set when the dialog lists them), for slash completion. */
const namesCache = new Map<string, string[]>()
export const cachedSkillNames = (agentId: string | null): string[] => (agentId ? namesCache.get(agentId) ?? [] : [])
export const rememberSkillNames = (agentId: string, names: string[]): void => { namesCache.set(agentId, names) }
