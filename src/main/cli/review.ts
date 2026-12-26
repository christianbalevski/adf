import { isAbsolute, resolve } from 'node:path'
import type { AgentSummary, ReviewInfo, TrackedAgentsList } from '../../shared/daemon-client/types'
import { LIMITED_ACCESS, LIMITED_ACCESS_NOTE, limitedAccessChoice, NOTHING_TO_LIMIT } from '../../shared/utils/limited-access'
import { cleanText } from '../../shared/utils/review-text'
import { exactCommand } from './owner-approval'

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

/** The file of an agent named by path, id or name. `local`: the daemon runs here, so a relative path is one of this folder. */
async function fileOf(wanted: string, request: Request, local: boolean): Promise<string> {
  if (isAbsolute(wanted) || /[\\/]|\.adf$/i.test(wanted)) return local ? resolve(wanted) : wanted
  const loaded = await request('GET', '/agents') as AgentSummary[]
  const { folders } = await request('GET', '/tracked-dirs/agents/all') as TrackedAgentsList
  const files = new Set([
    ...loaded.filter(a => a.filePath && [a.id, a.handle, a.name].includes(wanted)).map(a => a.filePath as string),
    ...folders.flatMap(f => f.agents).filter(a => [a.agentId, a.name].includes(wanted)).map(a => a.filePath),
  ])
  if (files.size === 0) throw new Error(`Unknown agent "${cleanText(wanted)}". Name its file with the full path.`)
  if (files.size > 1) throw new Error([`More than one agent file answers to "${cleanText(wanted)}". Name the file with its full path:`, ...[...files].map(f => `  ${cleanText(f)}`)].join('\n'))
  return [...files][0]
}

const reviewOf = async (filePath: string, request: Request) => await request('GET', `/agents/review?filePath=${encodeURIComponent(filePath)}`) as ReviewInfo

export async function runReview(argv: string[], request: Request, local = true): Promise<ReviewResult> {
  const { words, given } = split(argv, ['--limited', '--as-is'], REVIEW_USAGE)
  const [wanted, op, revision, extra] = words
  if (extra !== undefined || (op !== undefined && (op !== 'accept' || revision === undefined)) || given.length > (op ? 1 : 0)) throw new Error(`Usage:\n${REVIEW_USAGE}`)
  const filePath = await fileOf(wanted, request, local)
  const info = await reviewOf(filePath, request)
  const choice = limitedAccessChoice(info.summary)

  if (op === 'accept') {
    if (info.reviewed) return { data: info, text: `${cleanText(info.filePath)} is reviewed already. For limited access: adf limit-access` }
    if (given.length === 0) throw new Error('Say how to accept it: --limited (with limited access) or --as-is.')
    const limitAccess = given[0] === '--limited'
    if (limitAccess && !choice) throw new Error('This daemon is older and does not know limited access. Update it first.')
    if (info.summary.digest !== revision) throw new Error('This is not what was shown with that revision: the file changed. Nothing was accepted. Look at it again: adf review')
    const accepted = await request('POST', '/agents/review/accept', {
      filePath: info.filePath, digest: revision, ...(info.summary.identity?.needsClaim ? { claim: true } : {}), limitAccess,
    }) as ReviewInfo
    return { data: accepted, text: [`Accepted ${cleanText(info.filePath)}${limitAccess ? ' with limited access' : ' as it is'}.`, ...(accepted.limitedAccess?.changes ?? []).map(change => `- ${change}`)].join('\n') }
  }

  // The terminal app's folder is ESM: loaded on use, as everywhere in the CLI.
  const { limitedAccessLines, reviewLines } = await import('../tui/views/fleet/review')
  const lines = [cleanText(info.filePath), ...reviewLines(info).map(line => `  ${line}`), '', ...limitedAccessLines(info)]
  if (info.reviewed) return { data: info, text: [...lines, '', 'Reviewed already.'].join('\n') }
  const accept = (flag: string) => exactCommand('adf review', 'accept', [], info.summary.digest ?? null, true)
    .replace('adf review accept', `adf review ${quoted(info.filePath)} accept`).replace(/--yes$/, flag)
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
  const filePath = await fileOf(words[0], request, local)
  const info = await reviewOf(filePath, request)
  if (!info.reviewed) throw new Error('This agent is not reviewed yet. Its review offers limited access: adf review')
  if (!info.summary.limitedAccess) throw new Error('This daemon is older and does not know limited access. Update it first.')
  const { changes } = info.summary.limitedAccess
  const title = `${LIMITED_ACCESS} for ${cleanText(info.filePath)}`
  if (changes.length === 0) return { data: { filePath: info.filePath, changes }, text: `${title}\n${NOTHING_TO_LIMIT}` }
  if (given.length === 0) {
    return { data: { filePath: info.filePath, changes }, text: [title, ...changes.map(change => `- ${change}`), LIMITED_ACCESS_NOTE, '', 'Nothing was changed. Run it again with --yes to change this.'].join('\n'), unconfirmed: true }
  }
  const done = await request('POST', '/agents/limit-access', { filePath: info.filePath }) as { changes: string[] }
  return { data: done, text: [`${title}: done.`, ...done.changes.map(change => `- ${change}`)].join('\n') }
}
