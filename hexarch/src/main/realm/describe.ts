import type { GitState, PendingRequest, RequestResponse, ToolKind, Todo, TranscriptItem, Unit } from '@shared/types'
import { excerpt, reveal } from '@shared/util'

/** The words of a loop. They appear in notifications and are read aloud, so they name names. */
export interface Wording {
  title: string
  detail: string
}

const DETAIL = 400
const VERBATIM = 1000

/** For words the user acts on: what they quote has to be what is there. */
const exact = ({ title, detail }: Wording): Wording => ({ title: reveal(title), detail: reveal(detail) })

/** Markdown reduced to one flowing, speakable text. */
export function plain(markdown: string, max = DETAIL): string {
  const text = markdown
    .replace(/^[ \t]*(```|~~~)[^\n]*\n[\s\S]*?(\n[ \t]*\1[^\n]*|$(?![\s\S]))/gm, ' ')
    .replace(/!?\[([^\]\n]*)\]\([^)\n]*\)/g, '$1')
    .replace(/^#{1,6}\s+(.*?)[.:]?$/gm, '$1.')
    .replace(/^[ \t]*([-*+•]|\d+[.)])[ \t]+(.*?)[.;,]?$/gm, '$2;')
    .replace(/\*\*|__|`/g, '')
    .replace(/\s+/g, ' ')
    .replace(/;\s*$/, '.')
    .trim()
  if (text.length <= max) return text
  const cut = text.slice(0, max)
  const stop = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '))
  if (stop > max * 0.5) return cut.slice(0, stop + 1)
  const space = cut.lastIndexOf(' ')
  return `${cut.slice(0, space > 0 ? space : max - 1).trimEnd()}…`
}

const join = (...parts: (string | false | undefined)[]): string => parts.filter(Boolean).join(' ')
const clip = (text: string): string => (text.length <= VERBATIM ? text : `${text.slice(0, VERBATIM)}…`)
const sentence = (text: string): string => `${text.trim().replace(/[.\s]+$/, '')}.`
const count = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? '' : 's'}`
const list = (items: readonly string[], shown = 3): string =>
  items.length <= shown ? items.join(', ') : `${items.slice(0, shown).join(', ')} and ${items.length - shown} more`

/** "for 12 minutes", "for 2 hours" */
export function duration(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000))
  return minutes < 90 ? count(minutes, 'minute') : count(Math.round(minutes / 60), 'hour')
}

const VERBS: Record<ToolKind, string> = {
  command: 'run', edit: 'edit', read: 'read', search: 'search', web: 'use the web', mcp: 'use', agent: 'start a helper', other: 'use',
}

type Permission = Extract<PendingRequest, { kind: 'permission' }>

/** "run `npm test`", "edit src/app.ts" */
function wish({ tool, title }: Permission): string {
  if (tool.command) return `run \`${excerpt(tool.command, 70)}\``
  const diffs = tool.diffs ?? []
  if (diffs.length > 0) {
    const verb = diffs.every((d) => d.status === 'added') ? 'create' : diffs.every((d) => d.status === 'deleted') ? 'delete' : 'edit'
    return `${verb} ${diffs.length === 1 ? excerpt(diffs[0]!.path, 200) : count(diffs.length, 'file')}`
  }
  if (tool.kind === 'mcp' || tool.kind === 'other') return `use ${tool.name}`
  return title.trim() ? `${VERBS[tool.kind]}: ${excerpt(title, 70)}` : VERBS[tool.kind]
}

/** What a unit is waiting for, as in "waiting for ...". */
export function describeWait(request: PendingRequest): string {
  if (request.kind === 'permission') return reveal(`your approval to ${wish(request)}`)
  if (request.kind === 'plan') return 'your verdict on its plan'
  if (request.kind === 'question') return reveal(`your answer to "${excerpt(request.questions[0]?.text ?? request.title, 100)}"`)
  return reveal(`your input: ${excerpt(request.title, 80)}`)
}

export const describeRequest = (unit: Unit, request: PendingRequest): Wording => exact(wordRequest(unit, request))

function wordRequest(unit: Unit, request: PendingRequest): Wording {
  const escort = request.escortId ? unit.escorts.find((e) => e.id === request.escortId) : undefined
  const who = request.escortId ? `${unit.name}'s helper${escort ? ` ${escort.name}` : ''}` : unit.name

  switch (request.kind) {
    case 'permission': {
      const { tool } = request
      const diffs = tool.diffs ?? []
      const shortened = tool.command && excerpt(tool.command, 70) !== tool.command.trim()
      const lines = diffs.reduce((n, d) => ({ plus: n.plus + d.insertions, minus: n.minus + d.deletions }), { plus: 0, minus: 0 })
      const detail = join(
        ...(tool.warnings ?? []).map(sentence),
        request.reason && plain(request.reason),
        shortened && `Full command: ${clip(tool.command!.trim())}`,
        diffs.length > 1 && `Files: ${list(diffs.map((d) => d.path))}.`,
        diffs.length > 0 && `${count(lines.plus, 'line')} added, ${lines.minus} removed.`,
        tool.cwd && tool.cwd !== unit.cwd && `In ${tool.cwd}.`,
      )
      const fallback = unit.objective ? `While working on: ${unit.objective}` : request.title
      return { title: `${who} wants to ${wish(request)}`, detail: detail || fallback }
    }
    case 'question': {
      const [first, ...others] = request.questions
      const options = first?.options.map((o) => o.label) ?? []
      return {
        title: `${who} asks: ${excerpt(first?.text ?? request.title, 140)}`,
        detail: join(
          options.length > 0 && `Choices: ${list(options, 6)}.`,
          first?.allowText && options.length > 0 && 'Or answer in your own words.',
          others.length > 0 && `Then ${count(others.length, 'more question')}: ${list(others.map((q) => excerpt(q.text, 80)))}`,
        ) || excerpt(first?.text ?? request.title, DETAIL),
      }
    }
    case 'plan': {
      const heading = request.plan.split('\n').find((line) => line.trim())?.replace(/^#+\s*/, '').replace(/\*\*|`/g, '').replace(/^plan:?\s*/i, '')
      return { title: `${who} has a plan ready: ${excerpt(heading || unit.objective || request.title, 90)}`, detail: plain(request.plan) }
    }
    case 'form':
      return {
        title: `${who} needs your input: ${excerpt(request.title, 90)}`,
        detail: join(plain(request.message), request.url && `Opens ${request.url}`),
      }
  }
}

/** What the user decided, for the ledger and for the next engine to know. */
export function describeAnswer(request: PendingRequest, response: RequestResponse): { note: string; remark?: string } {
  const said = response.message?.trim() ? `: ${response.message.trim()}` : ''
  if (request.kind === 'permission' || request.kind === 'plan') {
    const option = request.options.find((o) => o.id === response.optionId)
    const note = `${option?.label ?? response.optionId ?? 'Answered'}${said}`
    const denied = option?.role === 'deny'
    if (request.kind === 'plan') return { note, remark: `You ${denied ? 'sent the plan back' : `approved the plan (${option?.label ?? 'yes'})`}${said}` }
    return denied || said ? { note, remark: `You ${denied ? 'refused to let it' : 'let it'} ${wish(request)}${said}` } : { note }
  }
  if (request.kind === 'form') {
    return { note: `${response.optionId ?? 'Answered'}${said}`, remark: `You ${response.optionId === 'decline' ? 'declined' : 'filled in'} "${request.title}"${said}` }
  }
  const answers = request.questions.map((q) => {
    const answer = response.answers?.[q.id]
    const text = answer === undefined ? '(no answer)' : Array.isArray(answer) ? answer.join(', ') : String(answer)
    return { q: q.text, a: q.secret ? '(kept secret)' : text }
  })
  return {
    note: `${answers.map(({ a }) => a).join('; ')}${said}`,
    remark: `You answered: ${answers.map(({ q, a }) => `${q} → ${a}`).join('\n')}${said}`,
  }
}

/** The engine let go of the request and then failed at what the answer asked for. */
export function describeLostAnswer(unit: Unit, request: PendingRequest, answer: string, error: string): Wording {
  return exact({
    title: `${unit.name} did not get your answer: ${excerpt(error, 100)}`,
    detail: `It was waiting for ${describeWait(request)}. You answered: "${clip(answer)}". Tell it with your next order.`,
  })
}

export interface EndingFacts {
  error?: string
  ask?: string
  /** The unit's last message of the turn. */
  closing?: string
  /** Orders that will not be sent before the user acts. */
  held?: number
}

const heldNote = (held = 0): string | false =>
  held > 0 && `${count(held, 'order')} ${held === 1 ? 'is' : 'are'} still queued and will follow your next one.`

export function describeEnding(kind: 'error' | 'unfinished' | 'reply' | 'report', unit: Unit, facts: EndingFacts): Wording {
  const { name } = unit
  const about = unit.objective && `It was working on: ${unit.objective}`
  const closing = facts.closing ? plain(facts.closing) : ''
  switch (kind) {
    case 'error': {
      const error = facts.error?.trim() || 'The engine gave no reason.'
      return {
        title: `${name} hit an error: ${excerpt(error, 100)}`,
        detail: join(excerpt(error, 100) !== error && plain(error), about && `${about}.`, heldNote(facts.held)),
      }
    }
    case 'unfinished': {
      const open = unit.todos.filter((t) => t.status !== 'done')
      if (open.length === 0) {
        return { title: `${name} was cut off before finishing${unit.objective && `: ${excerpt(unit.objective, 70)}`}`, detail: join(closing || about || 'The turn was interrupted, though not from here.', heldNote(facts.held)) }
      }
      return {
        title: `${name} stopped with ${open.length} of ${count(unit.todos.length, 'step')} open`,
        detail: join(`Next: ${list(nextSteps(open), 3)}.`, closing && `Last message: ${closing}`, heldNote(facts.held)),
      }
    }
    case 'reply':
      return exact({ title: `${name} asks: ${facts.ask ?? excerpt(closing, 140)}`, detail: join(closing, heldNote(facts.held)) })
    case 'report':
      return {
        title: `${name} finished${unit.objective && `: ${excerpt(unit.objective, 80)}`}`,
        detail: join(closing || 'It ended without a closing message.', heldNote(facts.held)),
      }
  }
}

const nextSteps = (open: readonly Todo[]): string[] =>
  [...open].sort((a, b) => Number(b.status === 'active') - Number(a.status === 'active')).map((t) => excerpt(t.text, 80))

export function describeStall(unit: Unit, now: number, lastSign: number, last: TranscriptItem | undefined): Wording {
  const title = `${unit.name} has been quiet for ${duration(now - lastSign)}`
  if (last?.type === 'tool' && last.status === 'running') {
    const what = last.kind === 'command' ? `running \`${excerpt(last.title, 100)}\`` : `busy with ${last.name}: ${excerpt(last.title, 100)}`
    return exact({ title, detail: `It is still ${what}, started ${duration(now - last.at)} ago. That may simply take long; interrupt it if it looks stuck.` })
  }
  const doing = unit.activity || (last?.type === 'tool' ? `${last.name} ${excerpt(last.title, 100)}` : '')
  return exact({ title, detail: join(doing ? `Last seen: ${doing.replace(/[.…]+$/, '')}.` : 'It has not shown any activity since your order.', unit.objective && `Working on: ${unit.objective}`) })
}

export function describeChanges(where: { city: string; unit?: string }, git: GitState, files: readonly string[]): Wording {
  return exact({
    title: where.unit ? `${where.unit} left uncommitted changes in its worktree` : `Uncommitted changes in ${where.city}`,
    detail: `${count(git.changedFiles, 'file')} changed on ${git.branch} (+${git.insertions} −${git.deletions}): ${list(files)}.`,
  })
}
