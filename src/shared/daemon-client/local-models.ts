import type { LocalModelsOp } from '../types/local-models.types'

/** `query`: arguments go in the query string; `body`: in a JSON body. */
export const LOCAL_MODELS_ROUTES: { readonly [Op in LocalModelsOp]: { method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'; path: string; args: 'none' | 'query' | 'body' } } = {
  'state': { method: 'GET', path: '/local-models', args: 'none' },
  'settings.update': { method: 'PATCH', path: '/local-models/settings', args: 'body' },
  'engine.install': { method: 'POST', path: '/local-models/engine/install', args: 'body' },
  'engine.check': { method: 'POST', path: '/local-models/engine/check', args: 'none' },
  'engine.start': { method: 'POST', path: '/local-models/engine/start', args: 'none' },
  'engine.stop': { method: 'POST', path: '/local-models/engine/stop', args: 'none' },
  'engine.log': { method: 'GET', path: '/local-models/engine/log', args: 'none' },
  'engine.key': { method: 'GET', path: '/local-models/engine/key', args: 'none' },
  'catalog.tested': { method: 'GET', path: '/local-models/catalog/tested', args: 'none' },
  'catalog.search': { method: 'GET', path: '/local-models/catalog', args: 'query' },
  'catalog.detail': { method: 'GET', path: '/local-models/catalog/detail', args: 'query' },
  'model.download': { method: 'POST', path: '/local-models/models/download', args: 'body' },
  'model.pause': { method: 'POST', path: '/local-models/models/pause', args: 'body' },
  'model.delete': { method: 'DELETE', path: '/local-models/models', args: 'query' },
  'model.load': { method: 'POST', path: '/local-models/models/load', args: 'body' },
  'model.unload': { method: 'POST', path: '/local-models/models/unload', args: 'body' },
  'model.options': { method: 'PUT', path: '/local-models/models/options', args: 'body' },
  'model.benchmark': { method: 'POST', path: '/local-models/models/benchmark', args: 'body' },
  'token.set': { method: 'PUT', path: '/local-models/token', args: 'body' },
}
