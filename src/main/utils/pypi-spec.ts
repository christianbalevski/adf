// Package specs are passed to `uv tool install`, which also takes options and
// local paths. Accept only a PyPI requirement (name, optional extras, optional
// version) or an https URL.
const NAME = String.raw`[A-Za-z0-9](?:[\w.-]*[A-Za-z0-9])?`
const VERSION = String.raw`[A-Za-z0-9][\w.*+!-]*`
const CONSTRAINT = String.raw`(?:===?|~=|!=|<=?|>=?) ?${VERSION}`
const REQUIREMENT = new RegExp(
  String.raw`^${NAME}(?:\[${NAME}(?:, ?${NAME})*\])?(?:@${VERSION}| ?${CONSTRAINT}(?:, ?${CONSTRAINT})*)?$`
)
// uv reads a bare archive file name as a local path.
const ARCHIVE = /\.(?:whl|zip|tgz|tbz|txz|tar(?:\.\w+)?)$/i
const URL_SPEC = /^(?:git\+)?https:\/\/[^\s"'`\\]+$/
const VERSION_ONLY = new RegExp(`^${VERSION}$`)

/** `name @ address`, the one form of an address uv takes that a server's package cannot be: it is stored and found as written. */
const NAMED_URL = /^[^@/\\:]+@ ?(?:git\+)?https:\/\//
const LOCAL_PATH = /[\\/]|^[a-z]:|^\.+$|^~/i

/** What is wrong with a package that is not accepted, and what works instead. */
function problem(pkg: string): string {
  if (NAMED_URL.test(pkg)) return 'a name together with an address is not supported. Give the address alone.'
  const why = /^[a-z][\w+.-]+:\/\//i.test(pkg) && !/file:/i.test(pkg) ? 'this kind of address is not supported. '
    : LOCAL_PATH.test(pkg) || ARCHIVE.test(pkg) ? 'local paths are not supported. ' : ''
  return `${why}Use a name on PyPI, such as "pkg", "pkg[extra]" or "pkg==1.0", or an address that starts with https:// or git+https://.`
}

/** Throws unless `pkg` (and `version`, when given) is a spec described above. */
export function assertPypiSpec(pkg: string, version?: string): void {
  const requirement = REQUIREMENT.test(pkg) && !ARCHIVE.test(pkg)
  if (!requirement && !URL_SPEC.test(pkg)) throw new Error(`Invalid Python package name "${pkg}": ${problem(pkg)}`)
  if (version && !VERSION_ONLY.test(version)) throw new Error(`Invalid Python package version: ${version}`)
}
