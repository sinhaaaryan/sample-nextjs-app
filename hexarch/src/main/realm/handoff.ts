import type { Todo, TranscriptItem } from '@shared/types'
import type { Survey } from './git'

export const BRIEF_BUDGET = 24_000
export const CARRY_ON = 'Carry on with the work from where the previous agent left it.'

/** Transcript ids of the realm's own notes about what the user decided; briefs treat them as instructions. */
export const DECISION_PREFIX = 'decision-'

export interface BriefInput {
  /** The part of the transcript the new engine has not seen, oldest first. */
  items: readonly TranscriptItem[]
  /** Name of the previous engine. */
  from: string
  /** The new engine is picking up a session of its own and knows what came before `items`. */
  resuming: boolean
  cwd: string
  objective: string
  todos: readonly Todo[]
  git?: { survey: Survey; commits: readonly string[] }
  /** What was going on when the turn was interrupted. */
  inFlight?: string
  budget?: number
}

/** Shortens in the middle, where the least important part of a text usually is. */
export function squeeze(text: string, max: number): string {
  if (text.length <= max) return text
  const mark = '\n[… shortened …]\n'
  const room = Math.max(0, max - mark.length)
  const head = Math.ceil(room * 0.65)
  return `${text.slice(0, head)}${mark}${room > head ? text.slice(-(room - head)) : ''}`
}

/** As many of the newest entries as fit; says how many are missing. Order is kept. */
function newest(entries: readonly string[], max: number, noun: string): string {
  // One enormous entry must not push out all the others.
  if (entries.reduce((sum, entry) => sum + entry.length + 1, 0) > max) {
    entries = entries.map((entry, i) => squeeze(entry, Math.floor(max * (i === entries.length - 1 ? 0.6 : 0.3))))
  }
  const kept: string[] = []
  // Leaves room for the line that says what is missing.
  let room = max - 60
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!
    if (entry.length + 1 > room) {
      // The latest one matters most, so it is shortened rather than dropped.
      if (kept.length === 0 && room > 40) kept.unshift(squeeze(entry, room - 1))
      break
    }
    room -= entry.length + 1
    kept.unshift(entry)
  }
  const missing = entries.length - kept.length
  return [...(missing > 0 ? [`(${missing} earlier ${noun}${missing === 1 ? '' : 's'} left out)`] : []), ...kept].join('\n')
}

const indent = (text: string): string => text.trim().replace(/\n/g, '\n   ')

/** What the user said and decided, in order. */
function instructions(items: readonly TranscriptItem[]): string[] {
  const out: string[] = []
  for (const item of items) {
    if (item.escortId) continue
    if (item.type === 'user' && item.text.trim() !== CARRY_ON) {
      out.push(`- ${indent(item.text) || '(no text)'}${item.images?.length ? ` [with ${item.images.length} image(s), not included here]` : ''}`)
    } else if (item.type === 'notice' && item.id.startsWith(DECISION_PREFIX)) {
      out.push(`- (decision) ${indent(item.text)}`)
    }
  }
  return out
}

function filesChanged(items: readonly TranscriptItem[]): string[] {
  const files = new Map<string, { plus: number; minus: number; status: string }>()
  for (const item of items) {
    if (item.type !== 'tool' || item.status !== 'done') continue
    for (const diff of item.diffs ?? []) {
      const known = files.get(diff.path)
      // Last touched goes last, which is what survives trimming.
      files.delete(diff.path)
      files.set(diff.path, {
        plus: (known?.plus ?? 0) + diff.insertions,
        minus: (known?.minus ?? 0) + diff.deletions,
        status: known?.status === 'added' && diff.status === 'modified' ? 'added' : diff.status,
      })
    }
  }
  return [...files].map(([path, f]) => `- ${path} (${f.status}, +${f.plus} -${f.minus})`)
}

function commandsRun(items: readonly TranscriptItem[]): string[] {
  return items.flatMap((item) => {
    if (item.type !== 'tool' || item.kind !== 'command' || item.status === 'running') return []
    const failed = item.status === 'failed' || (item.exitCode ?? 0) !== 0
    const outcome = item.status === 'denied' ? 'not allowed by the user' : failed ? `failed${item.exitCode === undefined ? '' : `, exit code ${item.exitCode}`}` : 'ok'
    const tail = failed && item.output ? `\n   ${indent(item.output.trim().split('\n').slice(-6).join('\n').slice(-500))}` : ''
    return [`- ${item.title.replace(/\s+/g, ' ').slice(0, 200)} → ${outcome}${tail}`]
  })
}

const MARKS: Record<Todo['status'], string> = { pending: '[ ]', active: '[~]', done: '[x]' }

/**
 * Tells the next engine what it needs to take over, from the transcript alone. The user's own words
 * get whatever room the rest leaves, since they are the constraints.
 */
export function writeBrief(input: BriefInput): string {
  const { items, git } = input
  const budget = input.budget ?? BRIEF_BUDGET
  const share = (fraction: number): number => Math.floor(budget * fraction)

  const said = items.filter((item) => item.type === 'assistant' && !item.escortId && item.text.trim() !== '').map((item) => (item as { text: string }).text.trim())
  const plan = items.findLast((item) => item.type === 'plan')
  const files = filesChanged(items)
  const commands = commandsRun(items)
  const earlier = said.slice(0, -1).slice(-8).map((text) => `- ${squeeze(text, 400).replace(/\s*\n\s*/g, ' ')}`)
  const finished = input.todos.filter((todo) => todo.status === 'done').length

  const intro = input.resuming
    ? `You are taking this work back. Since your last message, another agent (${input.from}) worked on it in ${input.cwd}. This note covers what happened in the meantime; everything before it is in your own history.`
    : `You are taking over work in progress from another agent (${input.from}) in ${input.cwd}. You do not have its conversation; this note was put together from it. Do not redo what is done.`

  const section = (title: string, body: string | undefined): string => (body ? `## ${title}\n${body}` : '')

  const before = [
    '# Handoff',
    `${intro} The files on disk are the truth: check them where this note and they disagree.`,
    section('Objective', input.objective && squeeze(input.objective, share(0.03))),
  ]
  const afterwards = [
    section('Files changed', files.length > 0 ? newest(files, share(0.08), 'file') : undefined),
    section('Commands run', commands.length > 0 ? newest(commands, share(0.1), 'command') : undefined),
    section('Plan', plan?.type === 'plan' ? squeeze(plan.text.trim(), share(0.08)) : undefined),
    section('Decisions and findings along the way', earlier.length > 0 ? newest(earlier, share(0.06), 'message') : undefined),
    section('Last message from the previous agent', said.length > 0 ? squeeze(said.at(-1)!, share(0.12)) : undefined),
    section(
      'Todo list',
      input.todos.length > 0
        ? squeeze([...input.todos.filter((t) => t.status !== 'done').map((t) => `- ${MARKS[t.status]} ${t.text}`), ...(finished > 0 ? [`(${finished} done)`] : [])].join('\n'), share(0.05))
        : undefined,
    ),
    section(
      'Git',
      git &&
        squeeze(
          [
            `Branch ${git.survey.git.branch}, ${git.survey.git.changedFiles} file(s) with uncommitted changes.`,
            ...git.survey.files.slice(0, 30).map((path) => `- ${path}`),
            ...(git.commits.length > 0 ? ['Latest commits:', ...git.commits.map((commit) => `- ${commit}`)] : []),
          ].join('\n'),
          share(0.05),
        ),
    ),
    section('Interrupted while', input.inFlight && squeeze(input.inFlight, share(0.04))),
  ]

  const orders = instructions(items)
  const used = [...before, ...afterwards].filter(Boolean).join('\n\n').length
  const title = input.resuming ? 'What the user said in the meantime, oldest first' : 'What the user asked for, oldest first. All of it still applies unless a later line changes it'
  const room = budget - used - title.length - 10
  const wishes = orders.length > 0 ? section(title, newest(orders, room, 'message')) : ''

  return [...before, wishes, ...afterwards].filter(Boolean).join('\n\n')
}

/** The brief ahead of the user's own next words. */
export const withBrief = (brief: string, order: string): string => `${brief}\n\n---\n\nThe user's next message:\n\n${order}`
