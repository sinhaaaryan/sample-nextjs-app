import type { RealmCommand } from '@shared/commands'
import type { City, EngineStatus, Loop, PendingRequest, Question, RequestResponse, Unit } from '@shared/types'

/** What picking an answer does. 'open' looks at something and leaves the loop where it is. */
export type AnswerEffect =
  | { do: 'send'; commands: RealmCommand[] }
  | { do: 'open'; what: 'diff' | 'terminal' | 'conversation' | 'commit' }

export interface Answer {
  id: string
  label: string
  detail?: string
  tone: 'go' | 'stop' | 'plain'
  effect: AnswerEffect
}

export interface AnswerContext {
  unit?: Unit
  city?: City
  request?: PendingRequest
  engines: readonly EngineStatus[]
  now: number
}

export const CARRY_ON = 'Carry on from where you stopped.'
export const COMMIT_ORDER = 'Commit the work you have done so far with a clear message.'

const send = (...commands: RealmCommand[]): AnswerEffect => ({ do: 'send', commands })

/** The numbered answers for a loop, in the order of their keys. */
export function answersFor(loop: Loop, ctx: AnswerContext): Answer[] {
  const { unit, request } = ctx
  const close = (label: string): Answer => ({ id: 'close', label, tone: 'plain', effect: send({ type: 'loop.close', loopId: loop.id }) })
  const order = (id: string, label: string, text: string, tone: Answer['tone'] = 'go', detail?: string): Answer[] =>
    unit ? [{ id, label, detail, tone, effect: send({ type: 'unit.order', unitId: unit.id, text, via: 'text' }) }] : []
  const suggestion = unit?.suggestion ? order('suggestion', 'Send the suggestion', unit.suggestion, 'plain', unit.suggestion) : []
  const showDiff: Answer = { id: 'diff', label: 'See the changes', tone: 'plain', effect: { do: 'open', what: 'diff' } }

  switch (loop.kind) {
    case 'permission':
    case 'plan':
      if (!unit || (request?.kind !== 'permission' && request?.kind !== 'plan')) return []
      return [
        ...request.options.map((o): Answer => ({
          id: o.id,
          label: o.label,
          detail: o.description,
          tone: o.role === 'deny' ? 'stop' : o.role === 'allow' ? 'go' : 'plain',
          effect: send({ type: 'unit.respond', unitId: unit.id, requestId: request.id, response: { optionId: o.id } }),
        })),
        // Nobody is held up by a standing request, so it can also just go away.
        ...(request.standing ? [close('Dismiss')] : []),
      ]
    // These two have controls of their own.
    case 'question':
    case 'form':
      return []
    case 'error': {
      const other = unit && ctx.engines.find((e) => e.id !== unit.engine && e.id !== 'sim' && e.installed && e.signedIn !== false)
      return [
        ...order('retry', 'Try again', CARRY_ON),
        ...(unit && other
          ? [{
              id: 'swap',
              label: `Hand over to ${other.name}`,
              detail: 'It reads the conversation so far and carries on',
              tone: 'plain' as const,
              effect: send({ type: 'unit.swap', unitId: unit.id, engine: other.id, carryOn: true }),
            }]
          : []),
        { id: 'terminal', label: 'Open its terminal', tone: 'plain', effect: { do: 'open', what: 'terminal' } },
        close('Close without fixing'),
      ]
    }
    case 'reply':
      return [...suggestion, close('Nothing to add')]
    case 'unfinished':
      return [...order('carry-on', 'Carry on', CARRY_ON), ...suggestion, close('Leave it there')]
    case 'report':
      return [{ ...close('Mark as read'), tone: 'go' }, showDiff, ...suggestion]
    case 'stalled':
      return [
        {
          id: 'wait',
          label: 'Give it 10 more minutes',
          tone: 'go',
          effect: send({ type: 'loop.snooze', loopId: loop.id, snooze: { until: ctx.now + 10 * 60_000 } }),
        },
        ...(unit ? [{ id: 'interrupt', label: 'Interrupt it', tone: 'stop' as const, effect: send({ type: 'unit.interrupt', unitId: unit.id }) }] : []),
        { id: 'terminal', label: 'Open its terminal', tone: 'plain', effect: { do: 'open', what: 'terminal' } },
        close('It is fine, stop asking'),
      ]
    case 'changes':
      return [
        { id: 'commit', label: 'Commit', detail: 'Write the message yourself', tone: 'go', effect: { do: 'open', what: 'commit' } },
        ...order('ask-commit', `Ask ${unit?.name} to commit`, COMMIT_ORDER, 'plain'),
        showDiff,
        close('Leave it uncommitted'),
      ]
  }
}

/** A typed answer. Null when there is nobody to send it to. */
export function replyCommand(loop: Loop, text: string, ctx: Pick<AnswerContext, 'unit' | 'request'>): RealmCommand | null {
  const { unit, request } = ctx
  if (!unit) return null
  // An order replaces a standing request.
  if (!request || request.standing) return { type: 'unit.order', unitId: unit.id, text, via: 'text' }
  return { type: 'unit.respond', unitId: unit.id, requestId: request.id, response: redirect(request, text) }
}

/** "Not that, do this": turns the request down and says what to do instead. */
function redirect(request: PendingRequest, message: string): RequestResponse {
  if (request.kind === 'permission' || request.kind === 'plan') {
    return { optionId: request.options.find((o) => o.role === 'deny')?.id, message }
  }
  return request.kind === 'form' ? { optionId: 'decline', message } : { message }
}

export function replyPrompt(loop: Loop, name: string, standing = false): { label: string; placeholder: string } {
  if (standing) return { label: `Tell ${name} something else`, placeholder: 'Instead, …' }
  switch (loop.kind) {
    case 'permission': return { label: `Say no and tell ${name} something else`, placeholder: 'Instead, …' }
    case 'plan': return { label: 'Ask for changes to the plan', placeholder: 'Change this: …' }
    case 'question':
    case 'form': return { label: `Skip this and tell ${name} something else`, placeholder: 'Instead, …' }
    case 'reply': return { label: `Reply to ${name}`, placeholder: 'Your answer' }
    default: return { label: `Tell ${name} something`, placeholder: 'What next?' }
  }
}

/* ------------------------------------------------------------ questions */

export type QuestionDraft = Record<string, { labels: string[]; text: string }>

const EMPTY = { labels: [], text: '' }

export function pickOption(draft: QuestionDraft, question: Question, label: string): QuestionDraft {
  const { labels, text } = draft[question.id] ?? EMPTY
  if (!question.multiSelect) return { ...draft, [question.id]: { labels: [label], text: '' } }
  const next = labels.includes(label) ? labels.filter((l) => l !== label) : [...labels, label]
  return { ...draft, [question.id]: { labels: next, text } }
}

/** Typing your own answer replaces a single choice and adds to a multiple one. */
export function typeAnswer(draft: QuestionDraft, question: Question, text: string): QuestionDraft {
  const labels = question.multiSelect ? (draft[question.id]?.labels ?? []) : []
  return { ...draft, [question.id]: { labels, text } }
}

export function isAnswered(draft: QuestionDraft, question: Question): boolean {
  const answer = draft[question.id]
  return !!answer && (answer.labels.length > 0 || answer.text.trim() !== '')
}

export function toAnswers(draft: QuestionDraft, questions: readonly Question[]): NonNullable<RequestResponse['answers']> {
  return Object.fromEntries(
    questions.filter((q) => isAnswered(draft, q)).map((q) => {
      const { labels, text } = draft[q.id]!
      // Passwords go through exactly as typed.
      const own = q.secret ? text : text.trim()
      return [q.id, own ? [...labels, own] : labels]
    }),
  )
}

/* ---------------------------------------------------------------- forms */

export interface FormField {
  name: string
  label: string
  description?: string
  type: 'text' | 'number' | 'boolean' | 'select'
  options?: { value: string; label: string }[]
  required: boolean
  initial: string | boolean
}

/** Object schemas with primitive properties, as MCP elicitation sends them. */
export function formFields(schema: Record<string, unknown> | undefined): FormField[] {
  const properties = schema?.properties
  if (typeof properties !== 'object' || properties === null) return []
  const required = Array.isArray(schema?.required) ? (schema.required as unknown[]) : []
  return Object.entries(properties as Record<string, Record<string, unknown>>).map(([name, p]) => {
    const oneOf = Array.isArray(p.oneOf) ? (p.oneOf as { const?: unknown; title?: string }[]) : undefined
    const names = Array.isArray(p.enumNames) ? (p.enumNames as unknown[]) : []
    const options = Array.isArray(p.enum)
      ? p.enum.map((v, i) => ({ value: String(v), label: String(names[i] ?? v) }))
      : oneOf?.map((o) => ({ value: String(o.const), label: o.title ?? String(o.const) }))
    const type = options ? 'select' : p.type === 'boolean' ? 'boolean' : p.type === 'number' || p.type === 'integer' ? 'number' : 'text'
    return {
      name,
      label: typeof p.title === 'string' ? p.title : name,
      description: typeof p.description === 'string' ? p.description : undefined,
      type,
      options,
      required: required.includes(name),
      initial: type === 'boolean' ? p.default === true : p.default === undefined ? '' : String(p.default),
    }
  })
}

/** Leaves out what was left empty. */
export function formAnswers(fields: readonly FormField[], values: Record<string, string | boolean>): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {}
  for (const field of fields) {
    const value = values[field.name] ?? field.initial
    if (typeof value === 'boolean') out[field.name] = value
    else if (value !== '') out[field.name] = field.type === 'number' ? Number(value) : value
  }
  return out
}

export const missingField = (fields: readonly FormField[], values: Record<string, string | boolean>): FormField | undefined =>
  fields.find((f) => f.required && f.type !== 'boolean' && (values[f.name] ?? f.initial) === '')
