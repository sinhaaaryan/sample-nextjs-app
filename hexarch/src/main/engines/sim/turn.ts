import type { EngineEvent, OrderInput } from '@shared/engine'
import type {
  ContextGauge, Escort, FileDiff, PendingRequest, RequestOption, RequestResponse, Stance, Todo, ToolKind, TranscriptItem, TurnOutcome, Usage,
} from '@shared/types'
import type { Random } from './random'

/** What a turn needs from the session it runs in. */
export interface TurnHost {
  emit(event: EngineEvent): void
  readonly cwd: string
  readonly rng: Random
  /** 1 is a believable speed, Infinity takes no time at all. */
  readonly pace: number
  readonly context: ContextGauge
  stance: Stance
  /** Permissions granted with "always". */
  readonly granted: Set<string>
}

export class Interrupted extends Error {}
/** The turn fails, the session survives. */
export class TurnFailure extends Error {}
/** The engine process dies. */
export class Crash extends Error {}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never
type RequestDraft = DistributiveOmit<PendingRequest, 'id' | 'createdAt'>

export interface ToolCall {
  name: string
  kind: ToolKind
  title: string
  input?: unknown
  output?: string
  diffs?: FileDiff[]
  exitCode?: number
  ms?: number
  escortId?: string
}

export interface Permission {
  /** Remembered when the user picks "always". */
  key: string
  call: ToolCall
  reason?: string
  /** The stances that do not ask for this. */
  freeIn: Stance[]
}

type Item<T extends TranscriptItem['type']> = Extract<TranscriptItem, { type: T }>

/**
 * One turn of a simulated agent: the vocabulary scenarios are written in. It keeps track of everything left
 * open, so that ending the turn at any point leaves no request, tool, stream or escort dangling.
 */
export class Turn {
  readonly #host: TurnHost
  readonly #order: OrderInput
  readonly #startedAt = Date.now()
  readonly #abort = new AbortController()
  readonly #items = new Map<string, Item<'assistant' | 'thinking' | 'tool'>>()
  readonly #escorts = new Map<string, Escort>()
  readonly #requests = new Map<string, { request: PendingRequest; resolve(response: RequestResponse): void; reject(error: Error): void }>()
  #steers: OrderInput[] = []
  #onSteer: (() => void) | undefined
  #count = 0
  #sealed = false
  #ended = false

  constructor(host: TurnHost, order: OrderInput) {
    this.#host = host
    this.#order = order
  }

  get order(): string { return this.#order.text }
  get cwd(): string { return this.#host.cwd }
  get rng(): Random { return this.#host.rng }
  get stance(): Stance { return this.#host.stance }

  /* ------------------------------------------------ driven from outside */

  /** Announced even when already aborted, so that every accepted order leads to a turn that ends. */
  begin(): void {
    this.#host.emit({ type: 'turn-started' })
  }

  /** False when the turn is already ending and will not look at steers any more. */
  steer(input: OrderInput): boolean {
    if (this.#sealed || this.#abort.signal.aborted) return false
    this.#steers.push(input)
    this.#onSteer?.()
    return true
  }

  /** Orders folded in that no step has picked up yet. */
  takeSteers(): OrderInput[] {
    return this.#steers.splice(0)
  }

  /** From here on steers are refused. */
  seal(): void {
    this.#sealed = true
  }

  abort(): void {
    this.#abort.abort()
    for (const { reject } of this.#requests.values()) reject(new Interrupted())
  }

  respond(requestId: string, response: RequestResponse): void {
    const pending = this.#requests.get(requestId)
    if (!pending) throw new Error('This request is no longer open.')
    const { request } = pending
    if ('options' in request && response.optionId !== undefined && !request.options.some((option) => option.id === response.optionId)) {
      throw new Error('That is not one of the options.')
    }
    this.#requests.delete(requestId)
    this.#emit({ type: 'request-resolved', requestId })
    pending.resolve(response)
  }

  /** Closes whatever is still open and ends the turn. Calling it again does nothing. */
  end(outcome: TurnOutcome, error?: string): void {
    if (this.#ended) return
    this.#ended = true
    this.#abort.abort()
    const emit = (event: EngineEvent): void => this.#host.emit(event)
    for (const [requestId, { reject }] of this.#requests) {
      emit({ type: 'request-resolved', requestId })
      reject(new Interrupted())
    }
    this.#requests.clear()
    for (const item of this.#items.values()) {
      const closed = item.type === 'tool' ? { ...item, status: 'failed' as const, durationMs: Date.now() - item.at } : { ...item, streaming: false }
      emit({ type: 'transcript', op: { op: 'upsert', item: closed } })
    }
    this.#items.clear()
    for (const escort of this.#escorts.values()) emit({ type: 'escort', escort: { ...escort, status: 'stopped', activity: undefined, endedAt: Date.now() } })
    this.#escorts.clear()
    emit({ type: 'activity', text: '' })
    emit({ type: 'turn-ended', outcome, ...(error ? { error } : {}), durationMs: Date.now() - this.#startedAt })
  }

  /* -------------------------------------------------- used by scenarios */

  pause(ms: number): Promise<void> {
    const { signal } = this.#abort
    if (signal.aborted) return Promise.reject(new Interrupted())
    return new Promise((resolve, reject) => {
      const stop = (): void => {
        clearTimeout(timer)
        reject(new Interrupted())
      }
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', stop)
        resolve()
      }, ms / this.#host.pace)
      signal.addEventListener('abort', stop, { once: true })
    })
  }

  /** Goes silent until someone steers or interrupts. */
  async stall(): Promise<void> {
    if (this.#steers.length > 0) return
    await new Promise<void>((resolve, reject) => {
      this.#onSteer = resolve
      this.#abort.signal.addEventListener('abort', () => reject(new Interrupted()), { once: true })
    })
    this.#onSteer = undefined
  }

  activity(text: string): void {
    this.#emit({ type: 'activity', text })
  }

  async say(text: string, escortId?: string): Promise<void> {
    if (!escortId) await this.#acknowledgeSteers()
    await this.#stream('assistant', text, escortId)
  }

  async think(text: string, escortId?: string): Promise<void> {
    if (!escortId) this.activity('Thinking')
    await this.#stream('thinking', text, escortId)
  }

  async tool(call: ToolCall): Promise<void> {
    if (!call.escortId) await this.#acknowledgeSteers()
    const { ms = this.rng.between(500, 1800), output, escortId, exitCode, ...rest } = call
    const item: Item<'tool'> = { type: 'tool', ...this.#base(escortId), ...rest, status: 'running' }
    this.#items.set(item.id, item)
    this.#upsert(item)
    if (escortId) this.#updateEscort(escortId, { activity: describe(call) })
    else this.activity(describe(call))

    if (call.kind === 'command' && output) {
      const lines = output.split(/(?<=\n)/)
      item.output = ''
      for (const line of lines) {
        await this.pause(ms / lines.length)
        item.output += line
        this.#emit({ type: 'transcript', op: { op: 'append', itemId: item.id, field: 'output', text: line } })
      }
    } else {
      await this.pause(ms)
    }
    this.#items.delete(item.id)
    this.#upsert({ ...item, status: exitCode ? 'failed' : 'done', output, exitCode, durationMs: Date.now() - item.at })
    this.#spend(this.rng.between(40, 160), Math.ceil((output?.length ?? 0) / 4) + 60, escortId)
  }

  /** Asks unless the stance or an earlier "always" covers it. A refusal is recorded in the transcript. */
  async permit({ key, call, reason, freeIn }: Permission, force = false): Promise<{ allowed: boolean; message?: string }> {
    if (!force && (this.#host.granted.has(key) || freeIn.includes(this.stance))) return { allowed: true }
    const options: RequestOption[] = [
      { id: 'allow', label: 'Allow once', role: 'allow' },
      { id: 'always', label: `Always allow ${key}`, description: 'For the rest of this session', role: 'allow-always' },
      { id: 'deny', label: 'Deny', role: 'deny' },
    ]
    const response = await this.ask({
      kind: 'permission',
      title: describePermission(call),
      reason,
      tool: { name: call.name, kind: call.kind, command: call.kind === 'command' ? call.title : undefined, cwd: this.cwd, diffs: call.diffs, input: call.input },
      options,
      escortId: call.escortId,
    })
    if (response.optionId === 'always') this.#host.granted.add(key)
    const allowed = response.optionId === 'allow' || response.optionId === 'always'
    if (!allowed) {
      const { name, kind, title, input, diffs, escortId } = call
      this.#upsert({ type: 'tool', ...this.#base(escortId), name, kind, title, input, diffs, status: 'denied', output: response.message })
    }
    return { allowed, message: response.message }
  }

  ask(draft: RequestDraft): Promise<RequestResponse> {
    const request = { ...draft, id: this.#nextId('request'), createdAt: Date.now() } as PendingRequest
    return new Promise((resolve, reject) => {
      this.#emit({ type: 'activity', text: 'Waiting for you' })
      this.#requests.set(request.id, { request, resolve, reject })
      this.#emit({ type: 'request', request })
    })
  }

  /** Shows the list with everything before `active` done. Past the end, all of it is. */
  todos(texts: string[], active: number): void {
    const todos = texts.map((text, index): Todo => ({
      id: `${this.#order.id}:todo-${index}`, text, status: index < active ? 'done' : index === active ? 'active' : 'pending',
    }))
    this.#emit({ type: 'todos', todos })
  }

  async escort(name: string, task: string, work: (escortId: string) => Promise<string>): Promise<void> {
    const escort: Escort = { id: this.#nextId('escort'), name, task, status: 'working', startedAt: Date.now(), tokens: 0 }
    const call: Item<'tool'> = { type: 'tool', ...this.#base(), name: 'Task', kind: 'agent', title: `${name}: ${task}`, status: 'running', input: { agent: name, prompt: task } }
    this.#escorts.set(escort.id, escort)
    this.#items.set(call.id, call)
    this.#upsert(call)
    this.#emit({ type: 'escort', escort })
    const output = await work(escort.id)
    const finished: Escort = { ...this.#escorts.get(escort.id)!, status: 'done', activity: undefined, endedAt: Date.now() }
    this.#emit({ type: 'escort', escort: finished })
    this.#escorts.delete(escort.id)
    this.#upsert({ ...call, status: 'done', output, durationMs: Date.now() - call.at })
    this.#items.delete(call.id)
  }

  plan(text: string): void {
    this.#upsert({ type: 'plan', ...this.#base(), text })
  }

  notice(level: 'info' | 'warning' | 'error', text: string): void {
    this.#upsert({ type: 'notice', ...this.#base(), level, text })
  }

  compact(summary: string): void {
    this.#upsert({ type: 'compaction', ...this.#base(), text: summary })
    this.#host.context.used = Math.round(this.#host.context.used * 0.15) + 6_000
    this.#emit({ type: 'context', context: { ...this.#host.context } })
  }

  switchStance(stance: Stance): void {
    this.#host.stance = stance
    this.#emit({ type: 'config', patch: { stance } })
  }

  suggest(text: string): void {
    this.#emit({ type: 'suggestion', text })
  }

  /* ----------------------------------------------------------- internals */

  async #acknowledgeSteers(): Promise<void> {
    for (const { text } of this.#steers) {
      // Orders with a directive are carried out once the current scenario is over.
      if (!text.includes('[sim:')) await this.#stream('assistant', `Understood, taking that into account: ${text.trim() || 'the attached image'}`)
    }
    this.#steers = this.#steers.filter(({ text }) => text.includes('[sim:'))
  }

  async #stream(type: 'assistant' | 'thinking', text: string, escortId?: string): Promise<void> {
    const item: Item<'assistant' | 'thinking'> = { type, ...this.#base(escortId), text: '', streaming: true }
    this.#items.set(item.id, item)
    this.#upsert(item)
    for (const chunk of text.match(/(?:\S+\s*){1,4}|\s+/g) ?? []) {
      await this.pause(60)
      item.text += chunk
      this.#emit({ type: 'transcript', op: { op: 'append', itemId: item.id, field: 'text', text: chunk } })
    }
    this.#items.delete(item.id)
    this.#upsert({ ...item, streaming: false })
    this.#spend(Math.ceil(text.length / 4), 0, escortId)
  }

  #spend(output: number, input: number, escortId?: string): void {
    const { context } = this.#host
    const delta: Usage = { inputTokens: input, outputTokens: output, cachedTokens: escortId ? 2_000 : context.used }
    delta.costUsd = (delta.inputTokens * 3 + delta.outputTokens * 15 + delta.cachedTokens * 0.3) / 1e6
    this.#emit({ type: 'usage', delta })
    if (escortId) return this.#updateEscort(escortId, { tokens: (this.#escorts.get(escortId)?.tokens ?? 0) + input + output })
    context.used = Math.min(context.window, context.used + input + output)
    this.#emit({ type: 'context', context: { ...context } })
  }

  #updateEscort(id: string, patch: Partial<Escort>): void {
    const escort = this.#escorts.get(id)
    if (!escort) return
    const next = { ...escort, ...patch }
    this.#escorts.set(id, next)
    this.#emit({ type: 'escort', escort: next })
  }

  #upsert(item: TranscriptItem): void {
    this.#emit({ type: 'transcript', op: { op: 'upsert', item: { ...item } } })
  }

  /** Throwing here is what stops scenario code that is still running, such as a parallel escort. */
  #emit(event: EngineEvent): void {
    if (this.#abort.signal.aborted) throw new Interrupted()
    this.#host.emit(event)
  }

  #base(escortId?: string): { id: string; at: number; escortId?: string } {
    return { id: this.#nextId('item'), at: Date.now(), ...(escortId ? { escortId } : {}) }
  }

  /** Order ids are unique, so these stay unique across restarts too. */
  #nextId(kind: string): string {
    return `${this.#order.id}:${kind}-${++this.#count}`
  }
}

function describe({ kind, title }: ToolCall): string {
  const verb: Partial<Record<ToolKind, string>> = { command: 'Running', edit: 'Editing', read: 'Reading', search: 'Searching for', web: 'Looking up' }
  return `${verb[kind] ?? 'Using'} ${title}`
}

function describePermission({ kind, title, name }: ToolCall): string {
  if (kind === 'command') return `Run ${title}`
  if (kind === 'edit') return `Edit ${title}`
  return `Use ${name}: ${title}`
}
