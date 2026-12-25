/**
 * A file: URL without its scheme, slashes unified and escapes decoded once.
 * Two or more slashes at the start name a host or a device.
 */
function filePart(url: string): string {
  return url
    .replace(/^file:/i, '')
    .replace(/[?#].*$/s, '')
    .replace(/%([0-9a-f]{2})/gi, (_escape, hex: string) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\\/g, '/')
    .toLowerCase()
}

function namesHost(url: string): boolean {
  const part = filePart(url)
  const [, host, path] = /^\/\/([^/]*)(.*)$/s.exec(part) ?? [undefined, '', part]
  // After an empty host: a second pair of slashes (//host/share) or a device path (\\?\, \\.\, \??\).
  return host !== '' || /^\/(?:\/|[?.]{1,2}\/)/.test(path)
}

/** host/share/folder/… of a share, however many slashes or \\?\UNC\ introduce it. */
const sharePath = (url: string): string => filePart(url).replace(/^\/+/, '').replace(/^\?\/+unc\/+/, '')

/**
 * Whether a file: URL leads to another computer or to a device instead of a
 * local file. `ownFolder` is the file: URL of the app's own page folder: when
 * the app itself runs from a share, the files under it are its own.
 */
export function fileUrlLeavesComputer(url: string, ownFolder: string): boolean {
  if (!/^file:/i.test(url) || !namesHost(url)) return false
  if (!namesHost(ownFolder)) return true
  const target = sharePath(url)
  return /\/\.\.(?:\/|$)/.test(target) || !target.startsWith(`${sharePath(ownFolder).replace(/\/+$/, '')}/`)
}

/** The file: URL of a folder path, for `ownFolder`. */
export function folderFileUrl(path: string): string {
  const slashes = path.replace(/\\/g, '/')
  return `file://${slashes.startsWith('/') ? '' : '/'}${encodeURI(slashes).replace(/[?#]/g, encodeURIComponent)}`
}
