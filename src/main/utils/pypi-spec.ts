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

/** Throws unless `pkg` (and `version`, when given) is a spec described above. */
export function assertPypiSpec(pkg: string, version?: string): void {
  const requirement = REQUIREMENT.test(pkg) && !ARCHIVE.test(pkg)
  if (!requirement && !URL_SPEC.test(pkg)) throw new Error(`Invalid Python package name: ${pkg}`)
  if (version && !VERSION_ONLY.test(version)) throw new Error(`Invalid Python package version: ${version}`)
}
