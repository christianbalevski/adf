import { isAbsolute, resolve } from 'node:path'
import type { ReviewInfo } from '../../shared/daemon-client/types'
import { authorizedCodeText, LIMITED_ACCESS, limitedAccessChoice, NOT_REVIEWED_TEXT, OLDER_RUNTIME_TEXT } from '../../shared/utils/limited-access'
import { limitedAccessLines, reviewLines } from '../../shared/utils/review-lines'
import { cleanText } from '../../shared/utils/review-text'

/**
 * `adf review`: what an agent file can do here, and accepting it, with limited
 * access or as it is. `adf limit-access`: limited access for an agent that is
 * accepted already. AGENT is an id or a name, or the path of the .adf file.
 */

export const REVIEW_USAGE = [
  'adf review FILE|AGENT  (show what the agent can do, which code is authorized, and what limited access changes)',
  'adf review FILE|AGENT accept REVISION --limited|--as-is  (accept exactly what was shown)',
].join('\n')
export const LIMIT_ACCESS_USAGE = 'adf limit-access FILE|AGENT [--yes]  (show what changes; --yes changes it. The agent must be stopped)'

type Request = (method: 'GET' | 'POST', path: string, body?: unknown) => Promise<unknown>

export interface ReviewResult {
  /** For --json. */
  data: unknown
  text: string
  /** Nothing was changed yet. */
  unconfirmed?: true
}

function split(argv: string[], flags: string[], usage: string): { words: string[]; given: string[] } {
  // A revision can start with a dash: only the words before it are options.
  const isFlag = (arg: string) => arg.startsWith('--') && flags.includes(arg)
  const words = argv.filter(arg => !isFlag(arg))
  if (words.length === 0 || words[0].startsWith('--')) throw new Error(`Usage:\n${usage}`)
  return { words, given: argv.filter(isFlag) }
}

/** The review of an agent named by path, id or name; the daemon knows the last two. `local`: it runs here, so a relative path is one of this folder. */
async function reviewOf(wanted: string, request: Request, local: boolean): Promise<ReviewInfo> {
  const isPath = isAbsolute(wanted) || /[\\/]|\.adf$/i.test(wanted)
  const query = isPath ? `filePath=${encodeURIComponent(local ? resolve(wanted) : wanted)}` : `agent=${encodeURIComponent(wanted)}`
  try {
    return await request('GET', `/agents/review?${query}`) as ReviewInfo
  } catch (err) {
    // An older daemon looks up no names.
    if (!isPath && err instanceof Error && /filePath is required/.test(err.message)) throw new Error(`${OLDER_RUNTIME_TEXT} It finds a file by its full path only.`)
    if (!isPath && err instanceof Error && /Unknown agent/.test(err.message)) throw new Error(`${err.message.replace(/\.$/, '')}. If its folder is not tracked, name its file with the full path.`)
    throw err
  }
}

export async function runReview(argv: string[], request: Request, local = true): Promise<ReviewResult> {
  const { words, given } = split(argv, ['--limited', '--as-is'], REVIEW_USAGE)
  const [wanted, op, revision, extra] = words
  if (extra !== undefined || (op !== undefined && (op !== 'accept' || revision === undefined)) || given.length > (op ? 1 : 0)) throw new Error(`Usage:\n${REVIEW_USAGE}`)
  const info = await reviewOf(wanted, request, local)
  const choice = limitedAccessChoice(info.summary)

  if (op === 'accept') {
    if (info.reviewed) return { data: info, text: `${cleanText(info.filePath)} is reviewed already. For limited access: adf limit-access` }
    if (given.length === 0) throw new Error('Say how to accept it: --limited (with limited access) or --as-is.')
    const limitAccess = given[0] === '--limited'
    if (limitAccess && !choice) throw new Error(OLDER_RUNTIME_TEXT)
    if (info.summary.digest !== revision) throw new Error('This is not what was shown with that revision: the file changed. Nothing was accepted. Look at it again: adf review')
    const accepted = await request('POST', '/agents/review/accept', {
      filePath: info.filePath, digest: revision, ...(info.summary.identity?.needsClaim ? { claim: true } : {}), limitAccess,
    }) as ReviewInfo
    return { data: accepted, text: [`Accepted ${cleanText(info.filePath)}${limitAccess ? ' with limited access' : ' as it is'}.`, ...(accepted.accessLimited?.changes ?? []).map(change => `- ${change}`)].join('\n') }
  }

  const file = quoted(info.filePath)
  const lines = [
    cleanText(info.filePath), ...reviewLines(info).map(line => `  ${line}`),
    ...(authorizedCodeText(info.summary.authorizedFiles)?.more ? [`  All files with authorized code: adf --json review ${file}`] : []),
    '', ...limitedAccessLines(info),
  ]
  if (info.reviewed) return { data: info, text: [...lines, '', 'Reviewed already.'].join('\n') }
  const accept = (flag: string) => `adf review ${file} accept ${info.summary.digest} ${flag}`
  const limited = `  With limited access:  ${accept('--limited')}`
  const asIs = `  As it is:             ${accept('--as-is')}`
  const ways = !choice ? [asIs] : choice.preselected ? [`${limited}  (suggested: it is not your agent)`, asIs] : [asIs, limited]
  return { data: info, text: [...lines, '', 'Not reviewed, so it does not run. To accept exactly this:', ...ways].join('\n'), unconfirmed: true }
}

/** A path as one word of a command. One that a shell could read as more stays out of it. */
const quoted = (path: string): string => (/^[A-Za-z0-9_./:-]+$/.test(path) && !path.startsWith('-') ? path : /^[A-Za-z0-9_./:\\@+,=() -]+$/.test(path) && !path.startsWith('-') ? `"${path}"` : 'FILE')

export async function runLimitAccess(argv: string[], request: Request, local = true): Promise<ReviewResult> {
  const { words, given } = split(argv, ['--yes'], LIMIT_ACCESS_USAGE)
  if (words.length !== 1) throw new Error(`Usage:\n${LIMIT_ACCESS_USAGE}`)
  const info = await reviewOf(words[0], request, local)
  if (!info.reviewed) throw new Error(`${NOT_REVIEWED_TEXT} See: adf review`)
  if (!info.summary.limitedAccess) throw new Error(OLDER_RUNTIME_TEXT)
  const { changes, remaining } = info.summary.limitedAccess
  const title = `${LIMITED_ACCESS} for ${cleanText(info.filePath)}`
  const data = { filePath: info.filePath, changes, remaining }
  if (changes.length === 0) return { data, text: [title, ...limitedAccessLines(info)].join('\n') }
  if (given.length === 0) {
    return { data, text: [title, ...limitedAccessLines(info), '', 'Nothing was changed. Run it again with --yes to change this.'].join('\n'), unconfirmed: true }
  }
  const done = await request('POST', '/agents/limit-access', { filePath: info.filePath }) as { changes: string[] }
  return { data: done, text: [`${title}: done.`, ...done.changes.map(change => `- ${change}`), ...remaining].join('\n') }
}
