import { useState } from 'react'
import type { ProviderConfig } from '../../../shared/types/ipc.types'
import { LOCAL_PROVIDER_ID } from '../../../shared/types/local-models.types'
import type { AdfApi } from '../../../preload/api'
import { Button, SegmentedControl } from '../ui'
import { useSettingsApi } from '../settings/settings-runtime'
import { pickDefaultProvider } from '../../../shared/local-models/provider-availability'
import { localDefaultModel } from './local-models-view'
import { readLocalModels, runLocalModels, useLocalModels, type CatalogView, type LocalModelsView } from './local-models-state'
import { BrowseModels } from './BrowseModels'
import { FoundFolders, InstalledModels } from './InstalledModels'
import { LocalModelsSettings } from './LocalModelsSettings'
import { MachineCard } from './MachineCard'
import { Alert, type LocalModelsPageContext } from './parts'

export interface LocalModelsPageProps {
  /** The picked server's name when it is another machine; null for this one. */
  serverName: string | null
  /** The providers list of Settings, which saves it: the default model of new agents is in it. */
  providers: ProviderConfig[]
  setProviders: React.Dispatch<React.SetStateAction<ProviderConfig[]>>
  defaultProviderId: string | undefined
  setDefaultProviderId: (id: string | undefined) => void
}

/** Settings → Local models: the engine, the models on the machine, and more to download. */
export function LocalModelsPage(props: LocalModelsPageProps) {
  const api = useSettingsApi()
  const view = useLocalModels(api)
  if (!view.state) {
    return view.error ? (
      <Alert actions={<Button size="compact" onClick={() => void readLocalModels(api)}>Retry</Button>}>Local models could not be read. {view.error}</Alert>
    ) : (
      <div className="space-y-4" role="status" aria-label="Loading local models">
        <div className="h-[5.5rem] animate-pulse rounded-[var(--adf-ui-container-radius)] bg-[var(--adf-ui-surface)]" />
        <div className="h-48 animate-pulse rounded-[var(--adf-ui-container-radius)] bg-[var(--adf-ui-surface)]" />
      </div>
    )
  }
  return <Loaded {...props} api={api} view={view} state={view.state} />
}

type Tab = 'models' | 'browse' | 'settings'

function Loaded({ api, view, state, serverName, providers, setProviders, defaultProviderId, setDefaultProviderId }: LocalModelsPageProps & { api: AdfApi; view: LocalModelsView; state: NonNullable<LocalModelsView['state']> }) {
  // A machine without models opens on Browse; the tab then stays where the user put it.
  const [tab, setTab] = useState<Tab>(() => (state.models.length === 0 ? 'browse' : 'models'))
  const [logOpen, setLogOpen] = useState(false)
  const [catalog, setCatalog] = useState<CatalogView>({ sort: 'recommended' })
  const local = providers.find((p) => p.id === LOCAL_PROVIDER_ID)

  // The daemon keeps the provider's model on an installed one; the list Settings holds can be older than a download.
  const model = localDefaultModel(local?.defaultModel, state)
  const starts = pickDefaultProvider(providers.map((p) => (p === local ? { ...p, defaultModel: model ?? '' } : p)), defaultProviderId, state.settings)

  const setDefaultModel = local
    ? (id: string) => {
        setProviders((list) => list.map((p) => (p.id === LOCAL_PROVIDER_ID ? { ...p, defaultModel: id } : p)))
        setDefaultProviderId(LOCAL_PROVIDER_ID)
      }
    : null

  const page: LocalModelsPageContext = {
    api, view, state, setDefaultModel,
    defaultModel: starts?.id === LOCAL_PROVIDER_ID ? model : undefined,
    openSettings: () => { setLogOpen(false); setTab('settings') },
    openLog: () => { setLogOpen(true); setTab('settings') },
    download: (id) => void runLocalModels(api, id, 'model.download', { model: id }),
  }

  return (
    <div className="space-y-4">
      <MachineCard page={page} serverName={serverName} />
      {view.error && <Alert>The server does not answer. {view.error}</Alert>}
      {state.engine.status !== 'unsupported' && <>
        <SegmentedControl<Tab>
          ariaLabel="View"
          size="default"
          value={tab}
          onChange={(next) => { setLogOpen(false); setTab(next) }}
          options={[
            { value: 'models', label: state.models.length > 0 ? `Models (${state.models.length})` : 'Models' },
            { value: 'browse', label: 'Browse' },
            { value: 'settings', label: 'Settings' },
          ]}
        />
        {tab === 'models' && <InstalledModels page={page} onBrowse={() => setTab('browse')} />}
        {tab === 'browse' && <>
          {state.models.length === 0 && <FoundFolders page={page} />}
          <BrowseModels page={page} view={catalog} onView={setCatalog} />
        </>}
        {tab === 'settings' && <LocalModelsSettings page={page} serverName={serverName} logOpen={logOpen} />}
      </>}
    </div>
  )
}
