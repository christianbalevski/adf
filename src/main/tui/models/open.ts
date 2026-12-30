// /models: the models the daemon's computer runs itself. The words and the
// reading of options are `adf models`' own (cli/models-text.ts).

import type { TuiStore } from '../state/store'

export const MODELS_OVERLAY = 'models'
/** The view state of the dialog: a confirmation unmounts it, and it comes back where it was. */
export const MODELS_STATE = 'local-models'
/** What the daemon last answered: an operation that ends after such an unmount still shows. */
export const MODELS_DATA = 'local-models.data'

export const MODELS_TABS = [
  { id: 'installed', title: 'Installed' },
  { id: 'find', title: 'Find' },
  { id: 'engine', title: 'Engine' },
] as const

export type ModelsTab = typeof MODELS_TABS[number]['id']

export interface ModelsViewState {
  tab: ModelsTab
  query: string
}

/** With a query, Find opens on it. */
export function openModels(store: Pick<TuiStore, 'actions'>, view: Partial<ModelsViewState> = {}): void {
  store.actions.setViewState(MODELS_STATE, { tab: view.query ? 'find' : 'installed', query: '', ...view })
  store.actions.pushOverlay({ id: MODELS_OVERLAY, kind: MODELS_OVERLAY })
}
