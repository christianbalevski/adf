import { sep } from 'path'
import * as sqliteVec from 'sqlite-vec'

/**
 * Path of the sqlite-vec extension for loadExtension().
 *
 * Use this, never sqliteVec.load(): in a packaged app its path points inside
 * app.asar, which the native dlopen() cannot read (ENOTDIR / errno 20).
 * electron-builder unpacks sqlite-vec to app.asar.unpacked (`asarUnpack` in
 * electron-builder.yml). Elsewhere the path has no app.asar and is unchanged.
 */
export function vecExtensionPath(): string {
  return sqliteVec.getLoadablePath().replace(`app.asar${sep}`, `app.asar.unpacked${sep}`)
}
