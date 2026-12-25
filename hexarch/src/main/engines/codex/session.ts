import { randomUUID } from 'node:crypto'
import type { EngineEvent, EngineSession, EngineSink, OpenOptions, OrderInput } from '@shared/engine'
import type { ActionResult, EngineFeatures, PendingRequest, Question, RequestResponse, Stance, StanceOption, TurnOutcome, UnitConfig } from '@shared/types'
import { runAction, runSlashCommand } from './actions'
import { Coalescer } from './coalesce'
import type { FeatureSource } from './features'
import { describeTurnError } from './format'
import type { AutoReview, CodexConfig, Notification, RequestId, ServerRequest, Thread, ThreadItem, ThreadOpened, Turn, TurnError, UserInput } from './protocol'
import { openRequest, questionTitle, toList, type OpenRequest } from './requests'
import { RpcError } from './rpc'
import { SLOW_MS, type CodexServer, type ThreadHandler } from './server'
import { describeStances, PLAN_INSTRUCTION, threadSettings, turnSettings } from './stances'
import { agentThreads, agentTurn, createThreadState, describeAgent, settle, translate, type Escorts, type ThreadState } from './translate'

const TURN_END_WAIT_MS = 8_000
const STOP_MS = 8_000

/**
 * A running turn. Codex can use more than one id for the same turn (a review's `turn/started` and
 * `turn/completed` do not agree), but never runs two at once in a thread.
 */
interface ActiveTurn {
  ids: Set<string>
  startedAt: number
  /** Resolves when the turn has ended. */
  ended: Promise<void>
  end(): void
  plan?: string
  error?: TurnError
}

interface PendingEntry {
  request: PendingRequest
  threadId: string
  /** Set for requests of the server; unset for those this adapter raises itself. */
  rpcId?: RequestId
  /** Raised by the adapter, always as a standing request: any new order settles it. */
  respond?(response: RequestResponse): Promise<void>
  open?: OpenRequest
}

export class CodexSession implements EngineSession, ThreadHandler {
  readonly server: CodexServer
  readonly cwd: string
  private readonly source: FeatureSource
  private readonly out: Coalescer
  private readonly config: UnitConfig
  private userConfig: CodexConfig = {}
  private stances: StanceOption[] = []
  private planMode = false

  private threadId = ''
  private limitsKey = '[]'
  private model: string | undefined
  private effort: string | undefined
  historyMode: string | undefined

  private readonly main: ThreadState
  private readonly children = new Map<string, ThreadState>()
  private readonly escorts: Escorts = new Map()
  private readonly requests = new Map<string, PendingEntry>()
  private turn: ActiveTurn | undefined
  private readonly endedTurns = new Set<string>()
  private sending: Promise<unknown> = Promise.resolve()
  private state: 'opening' | 'open' | 'closing' | 'closed' = 'opening'

  /** What auto-review last refused, so the user can overrule it. */
  denied: AutoReview | undefined

  private constructor(server: CodexServer, source: FeatureSource, options: OpenOptions, sink: EngineSink) {
    this.server = server
    this.source = source
    this.cwd = options.cwd
    this.config = { ...options.config }
    this.out = new Coalescer(sink)
    this.main = createThreadState(options.cwd)
  }

  static async open(server: CodexServer, source: FeatureSource, options: OpenOptions, sink: EngineSink): Promise<CodexSession> {
    const session = new CodexSession(server, source, options, sink)
    try {
      await session.start(options)
    } catch (error) {
      session.state = 'closed'
      server.detach(session)
      throw error
    }
    return session
  }

  get sessionId(): string {
    return this.threadId
  }

  get busy(): boolean {
    return this.turn !== undefined
  }

  /** In Codex's own plan mode, which it leaves only when told to. */
  get planning(): boolean {
    return this.planMode && this.config.stance === 'plan'
  }

  /** "active Fix the build": status and objective, or undefined without a goal. */
  get goal(): string | undefined {
    return this.main.goal
  }

  /* ---------------------------------------------------------- opening */

  private async start(options: OpenOptions): Promise<void> {
    const base = await this.source.base(this.cwd)
    this.userConfig = base.config
    this.planMode = base.stances.planMode
    this.stances = describeStances(base.stances)
    this.requireStance(this.config.stance)
    this.effort = this.config.effort
    const params = {
      cwd: this.cwd,
      ...threadSettings(this.config.stance),
      ...(this.config.model ? { model: this.config.model } : {}),
      ...(this.config.effort ? { config: { model_reasoning_effort: this.config.effort } } : {}),
    }
    let opened = options.resume ? await this.resume(options.resume, params) : undefined
    if (!opened) {
      opened = await this.server.request<ThreadOpened>('thread/start', params, SLOW_MS)
      this.threadId = opened.thread.id
      this.server.attach(this.threadId, this)
    }
    // A thread that was still loaded comes back with its old settings; the next turn brings the new ones.
    this.model = this.config.model ?? opened.model
    this.effort ??= opened.reasoningEffort ?? undefined
    this.historyMode = opened.thread.historyMode
    this.assertOpen()
    this.state = 'open'
    this.emit({ type: 'session', sessionId: this.threadId, ...(this.model ? { model: this.model } : {}) })
    if (options.resume && this.threadId !== options.resume) {
      this.notice('warning', 'Codex no longer has the earlier conversation, so this is a new one.')
    }
    if (options.title && !options.resume && (await this.server.supports('thread/name/set'))) {
      await this.server.request('thread/name/set', { threadId: this.threadId, name: options.title }).catch(() => {})
    }
    if (options.resume) await this.readGoal()
  }

  /** Undefined if Codex does not have the thread, which includes threads that were never used. */
  private async resume(threadId: string, settings: object): Promise<ThreadOpened | undefined> {
    const params = { threadId, excludeTurns: true, ...settings }
    // Starts the server, then claims the thread before it is loaded: loading already reports on it.
    await this.server.supports('thread/resume')
    this.threadId = threadId
    this.server.attach(threadId, this)
    const resume = () => this.server.request<ThreadOpened>('thread/resume', params, SLOW_MS)
    try {
      return await resume()
    } catch (error) {
      if (!(error instanceof RpcError)) throw error
      if (/is archived/i.test(error.message)) {
        await this.server.request('thread/unarchive', { threadId })
        return resume()
      }
      if (!/no rollout found|not found/i.test(error.message)) throw error
      this.server.detach(this)
      this.threadId = ''
      return undefined
    }
  }

  private async readGoal(): Promise<void> {
    if (!(await this.server.supports('thread/goal/get'))) return
    const answer = await this.server.request<{ goal?: { status: string; objective: string } | null }>('thread/goal/get', { threadId: this.threadId }).catch(() => undefined)
    if (answer?.goal) this.main.goal = `${answer.goal.status} ${answer.goal.objective}`
  }

  /* ----------------------------------------------------------- orders */

  send(input: OrderInput): Promise<void> {
    this.settleOwnRequests()
    return this.inOrder(async () => {
      // More may have been raised while earlier orders were on their way.
      this.settleOwnRequests()
      if (await runSlashCommand(this, input.text)) return
      await this.deliver(toUserInput(input), input.id)
    })
  }

  /** Sends a message that is not one of the realm's orders. */
  say(text: string): Promise<void> {
    return this.inOrder(() => this.deliver(toUserInput({ text }), randomUUID()))
  }

  private inOrder<T>(work: () => Promise<T>): Promise<T> {
    const result = this.sending.then(() => {
      this.assertOpen()
      return work()
    })
    this.sending = result.catch(() => {})
    return result
  }

  private async deliver(input: UserInput[], id: string): Promise<void> {
    const running = this.turn
    if (running) {
      try {
        const expectedTurnId = [...running.ids].at(-1)
        await this.server.request('turn/steer', { threadId: this.threadId, input, expectedTurnId, clientUserMessageId: id })
        return
      } catch (error) {
        if (!(error instanceof RpcError)) throw error
        if (!/no active turn/i.test(error.message)) throw new Error(`Codex cannot take a message right now: ${error.message}`)
        // It ended while the message was on its way. Its end is reported first, then a new turn starts.
        await within(running.ended, TURN_END_WAIT_MS)
        if (this.turn === running) this.endTurn('completed')
        // The message replaces the plan offered at that end. A question may still want its own answer.
        this.settleOwnRequests('plan')
      }
    }
    this.assertOpen()
    const planned = this.config.stance === 'plan' && !this.planMode ? [...toUserInput({ text: PLAN_INSTRUCTION }), ...input] : input
    const params = { threadId: this.threadId, input: planned, clientUserMessageId: id, ...this.settings() }
    try {
      const { turn } = await this.server.request<{ turn: Turn }>('turn/start', params, SLOW_MS)
      this.beginTurn(turn.id)
    } catch (error) {
      // Only opening it again helps when Codex has unloaded the thread.
      if (error instanceof RpcError && /thread not found/i.test(error.message)) this.finish(error)
      throw error
    }
  }

  async interrupt(): Promise<void> {
    // An order that was just sent may not have become a turn yet.
    if (!this.turn) await within(this.sending, 2_000)
    // Otherwise Codex would sooner or later go on with it by itself.
    if (this.goal?.startsWith('active ')) await this.call('thread/goal/set', { status: 'paused' }, STOP_MS).catch(() => {})
    const stops: Promise<unknown>[] = []
    for (const [threadId, child] of this.children) {
      const turnId = child.turnActive ? child.turnId : undefined
      if (turnId) stops.push(this.server.request('turn/interrupt', { threadId, turnId }, STOP_MS).catch(() => {}))
    }
    const { turn } = this
    if (turn) {
      stops.push(this.stopTurn(turn))
      await within(turn.ended, TURN_END_WAIT_MS)
    }
    await Promise.all(stops)
    if (turn && this.turn === turn) this.endTurn('interrupted')
  }

  private async stopTurn(turn: ActiveTurn): Promise<void> {
    for (const turnId of [...turn.ids].reverse()) {
      if (this.turn !== turn) return
      try {
        await this.call('turn/interrupt', { turnId }, STOP_MS)
        return
      } catch (error) {
        // Not the id Codex goes by; an unanswered request is dealt with by whoever waits for the turn.
        if (!(error instanceof RpcError)) return
      }
    }
  }

  async respond(requestId: string, response: RequestResponse): Promise<void> {
    const entry = this.requests.get(requestId)
    if (!entry) throw new Error('This request is no longer open.')
    if (entry.respond) {
      // Open until Codex has taken the answer: if it does not, the user can answer again.
      await entry.respond(response)
      return this.resolveRequest(requestId)
    }
    if (!entry.open || entry.rpcId === undefined) return
    const { result, guidance, endsTurn } = entry.open.answer(response)
    // Goes first where it can, for the same reason.
    if (guidance && !endsTurn) await this.say(guidance)
    if (!this.requests.has(requestId)) return
    this.server.respond(entry.rpcId, result)
    this.resolveRequest(requestId)
    if (!guidance || !endsTurn) return
    if (this.turn) await within(this.turn.ended, TURN_END_WAIT_MS)
    await this.say(guidance)
  }

  /* -------------------------------------------------------- settings */

  async configure(patch: Partial<UnitConfig>): Promise<void> {
    this.assertOpen()
    const base = await this.source.base(this.cwd)
    this.stances = describeStances(base.stances)
    if (patch.stance) this.requireStance(patch.stance)
    const before = { config: { ...this.config }, model: this.model, effort: this.effort }
    Object.assign(this.config, patch)
    if ('model' in patch) {
      this.model = patch.model ?? base.defaultModel ?? this.model
      // The previous model's effort may not exist for this one.
      const model = base.models.find((candidate) => (candidate.model ?? candidate.id) === this.model)
      this.effort = this.config.effort ?? model?.defaultReasoningEffort ?? this.effort
    }
    if (patch.effort) this.effort = patch.effort
    try {
      await this.applySettings()
    } catch (error) {
      Object.assign(this.config, { model: undefined, effort: undefined }, before.config)
      this.model = before.model
      this.effort = before.effort
      throw error
    }
  }

  /** Turns carry the settings themselves; this is for whatever else runs in the thread. */
  async applySettings(): Promise<void> {
    if (await this.server.supports('thread/settings/update')) await this.call('thread/settings/update', this.settings())
  }

  private settings() {
    return turnSettings(this.config.stance, { model: this.model, effort: this.effort, config: this.userConfig, planMode: this.planMode })
  }

  private requireStance(stance: Stance): void {
    const option = this.stances.find(({ id }) => id === stance)
    if (option && !option.available) throw new Error(option.description)
  }

  features(): Promise<EngineFeatures> {
    return this.source.features(this.cwd, this)
  }

  act(actionId: string, args: Record<string, string | boolean>): Promise<ActionResult> {
    this.assertOpen()
    return runAction(this, this.source, actionId, args)
  }

  /** A request about this session's thread. */
  call<T>(method: string, params: object = {}, timeoutMs?: number): Promise<T> {
    return this.server.request<T>(method, { threadId: this.threadId, ...params }, timeoutMs)
  }

  /* --------------------------------------------------------- closing */

  async close(): Promise<void> {
    if (this.state === 'closing' || this.state === 'closed') return
    this.state = 'closing'
    try {
      await this.interrupt()
      if (await this.server.supports('thread/backgroundTerminals/clean')) await this.call('thread/backgroundTerminals/clean', {}, STOP_MS)
      await this.call('thread/unsubscribe', {}, STOP_MS)
    } catch {
      // Nothing to clean up in a server that is gone or stuck.
    }
    this.finish()
  }

  onDied(error: Error): void {
    this.finish(error)
  }

  private finish(error?: Error): void {
    if (this.state === 'closed') return
    this.server.detach(this)
    if (this.state === 'opening') {
      // Reported by open() itself.
      this.state = 'closed'
      return
    }
    if (this.turn) this.endTurn(error ? 'error' : 'interrupted', error?.message)
    for (const id of [...this.requests.keys()]) this.resolveRequest(id)
    const now = Date.now()
    for (const state of [this.main, ...this.children.values()]) this.emitAll(settle(state, now, true))
    for (const escort of this.escorts.values()) if (escort.status === 'working') this.emitAll(agentTurn(this.escorts, escort.id, 'interrupted', now))
    this.emit({ type: 'closed', ...(error ? { error: error.message } : {}) })
    this.out.flush()
    this.state = 'closed'
  }

  private assertOpen(): void {
    if (this.state === 'closing' || this.state === 'closed') throw new Error('This Codex session has been closed.')
  }

  /* ----------------------------------------------------------- turns */

  beginTurn(id: string): void {
    // The answer to turn/start can be read after the notifications of a turn that was over at once.
    if (this.endedTurns.has(id) || this.state === 'closed') return
    if (this.turn) {
      this.turn.ids.add(id)
      return
    }
    let end = () => {}
    const ended = new Promise<void>((resolve) => (end = resolve))
    this.turn = { ids: new Set([id]), startedAt: Date.now(), ended, end }
    this.main.turnActive = true
    this.emit({ type: 'turn-started' })
  }

  /** For orders that Codex carries out without a turn. The realm waits for one to end after every order. */
  emptyTurn(): void {
    if (this.turn) return
    this.beginTurn(randomUUID())
    this.endTurn('completed')
  }

  private turnCompleted(turn: Turn): void {
    const active = this.turn
    if (this.endedTurns.has(turn.id)) return
    this.endedTurns.add(turn.id)
    if (!active) return
    if (turn.status === 'failed') this.endTurn('error', describeTurnError(turn.error ?? active.error), turn.durationMs)
    else this.endTurn(turn.status === 'interrupted' ? 'interrupted' : 'completed', undefined, turn.durationMs)
  }

  private endTurn(outcome: TurnOutcome, error?: string, durationMs?: number | null): void {
    const { turn } = this
    if (!turn) return
    this.turn = undefined
    this.main.turnActive = false
    for (const id of turn.ids) this.endedTurns.add(id)
    this.emitAll(settle(this.main, Date.now(), false))
    for (const [id, entry] of this.requests) {
      if (entry.threadId === this.threadId && (!entry.respond || outcome !== 'completed')) this.resolveRequest(id)
    }
    if (turn.plan && outcome === 'completed' && this.config.stance === 'plan') this.offerPlan(turn.plan)
    this.emit({ type: 'turn-ended', outcome, ...(error ? { error } : {}), durationMs: durationMs ?? Date.now() - turn.startedAt })
    turn.end()
  }

  /* -------------------------------------------------- server messages */

  onAdopted(thread: Thread): void {
    this.child(thread.id)
    this.emit(describeAgent(this.escorts, thread, Date.now()))
  }

  onNotification(method: string, params: unknown, threadId: string | undefined): void {
    if (this.state === 'closed') return
    // Unknown methods are ignored by the translation as well.
    const note = { method, params } as Notification
    const now = Date.now()
    if (threadId && threadId !== this.threadId) return this.childNotification(note, this.child(threadId), threadId, now)

    switch (note.method) {
      case 'turn/started':
        this.beginTurn(note.params.turn.id)
        break
      case 'turn/completed':
        this.turnCompleted(note.params.turn)
        break
      case 'thread/archived':
      case 'thread/deleted':
      case 'thread/closed':
        this.finish()
        return
      case 'thread/settings/updated':
        this.settingsChanged(note.params.threadSettings)
        break
      case 'serverRequest/resolved':
        this.serverResolved(note.params.requestId)
        break
      case 'error':
        if (this.turn && !note.params.willRetry) this.turn.error = note.params.error
        break
      case 'item/autoApprovalReview/completed':
        this.reviewed(note.params)
        break
      case 'account/login/completed':
        if (!note.params.success) this.notice('error', `Signing in to Codex failed. ${note.params.error ?? ''}`.trim())
        break
      case 'mcpServer/oauthLogin/completed':
        if (!note.params.success) this.notice('error', `Signing in to ${note.params.name} failed. ${note.params.error ?? ''}`.trim())
        break
    }
    this.emitAll(translate(this.main, this.escorts, note, now))
    if (note.method === 'item/completed') this.itemCompleted(note.params.item)
    if (note.method === 'item/started' || note.method === 'item/completed') this.claimAgents(note.params.item)
    if (FEATURE_CHANGES.has(note.method) || (note.method === 'account/rateLimits/updated' && this.limitsChanged())) this.emit({ type: 'features-changed' })
  }

  private limitsChanged(): boolean {
    const before = this.limitsKey
    this.limitsKey = this.source.limitsKey
    return before !== this.limitsKey
  }

  private childNotification(note: Notification, state: ThreadState, threadId: string, now: number): void {
    if (note.method === 'turn/started') {
      state.turnActive = true
      state.turnId = note.params.turn.id
      this.emitAll(agentTurn(this.escorts, threadId, 'inProgress', now))
    } else if (note.method === 'serverRequest/resolved') this.serverResolved(note.params.requestId)
    this.emitAll(translate(state, this.escorts, note, now))
    if (note.method === 'item/started' || note.method === 'item/completed') this.claimAgents(note.params.item)
    if (note.method === 'item/autoApprovalReview/completed') this.reviewed(note.params)
    if (note.method === 'turn/completed') {
      state.turnActive = false
      this.emitAll(settle(state, now, false))
      for (const [id, entry] of this.requests) if (entry.threadId === threadId) this.resolveRequest(id)
      this.emitAll(agentTurn(this.escorts, threadId, note.params.turn.status, now))
    }
  }

  onRequest(id: RequestId, method: string, params: unknown, threadId: string): void {
    const state = threadId === this.threadId ? this.main : this.child(threadId)
    const itemId = (params as { itemId?: string }).itemId
    const open = openRequest({ method, params } as ServerRequest, {
      id: randomUUID(),
      now: Date.now(),
      cwd: this.cwd,
      escortId: state.escortId,
      item: itemId ? state.running.get(itemId) : undefined,
    })
    if (!open) return this.server.respondError(id, `Hexarch does not support ${method}.`)
    this.addRequest({ request: open.request, threadId, rpcId: id, open })
  }

  private child(threadId: string): ThreadState {
    let state = this.children.get(threadId)
    if (!state) {
      state = createThreadState(this.cwd, threadId)
      state.turnActive = true
      this.children.set(threadId, state)
    }
    return state
  }

  /** Subagents are first seen in the item that starts them. */
  private claimAgents(item: ThreadItem): void {
    for (const threadId of agentThreads(item)) {
      if (this.children.has(threadId) || threadId === this.threadId) continue
      this.child(threadId)
      this.server.attach(threadId, this)
      void this.server
        .request<{ thread: Thread }>('thread/read', { threadId, includeTurns: false })
        .then(({ thread }) => this.state === 'open' && this.emit(describeAgent(this.escorts, thread, Date.now())))
        .catch(() => {})
    }
  }

  private itemCompleted(item: ThreadItem): void {
    if (item.type === 'plan' && this.turn) this.turn.plan = item.text?.trim()
    if (item.type === 'agentMessage' && item.questions?.length) this.askLater(item.questions)
  }

  private reviewed(review: AutoReview): void {
    if (review.review.status !== 'denied') return
    this.denied = review
    this.emit({ type: 'features-changed' })
  }

  private settingsChanged({ model, effort }: { model?: string; effort?: string | null }): void {
    if (model && model !== this.model) {
      this.model = model
      this.config.model = model
      this.emit({ type: 'config', patch: { model } })
    }
    if (effort && effort !== this.effort) {
      this.effort = effort
      this.config.effort = effort
      this.emit({ type: 'config', patch: { effort } })
    }
  }

  /* -------------------------------------------------------- requests */

  private addRequest(entry: PendingEntry): void {
    this.requests.set(entry.request.id, entry)
    this.emit({ type: 'request', request: entry.request })
  }

  private resolveRequest(id: string): void {
    if (this.requests.delete(id)) this.emit({ type: 'request-resolved', requestId: id })
  }

  private serverResolved(rpcId: RequestId): void {
    for (const [id, entry] of this.requests) if (entry.rpcId === rpcId) this.resolveRequest(id)
  }

  private settleOwnRequests(kind?: PendingRequest['kind']): void {
    for (const [id, entry] of this.requests) if (entry.respond && (!kind || entry.request.kind === kind)) this.resolveRequest(id)
  }

  /** Codex writes its plan and stops; what to do with it is left to the client. */
  private offerPlan(plan: string): void {
    const labels: [Stance, string][] = [
      ['edits', 'Implement, editing freely'],
      ['ask', 'Implement, asking first'],
      ['auto', 'Implement with auto-review'],
    ]
    const available = new Set(this.stances.filter((stance) => stance.available).map((stance) => stance.id))
    this.addRequest({
      threadId: this.threadId,
      request: {
        id: randomUUID(),
        createdAt: Date.now(),
        standing: true,
        kind: 'plan',
        title: 'Plan ready',
        plan,
        options: [
          ...labels.filter(([stance]) => available.has(stance)).map(([stance, label]) => ({ id: stance, label, role: 'allow' as const })),
          { id: 'keep', label: 'Keep planning', description: 'Say what to change, or leave it for now.', role: 'deny' as const },
        ],
      },
      respond: async ({ optionId, message }) => {
        const chosen = labels.find(([stance]) => stance === optionId)?.[0]
        if (!chosen) return message?.trim() ? this.say(message.trim()) : undefined
        const before = this.config.stance
        await this.configure({ stance: chosen })
        try {
          await this.say(['Implement the plan.', message?.trim()].filter(Boolean).join('\n\n'))
        } catch (error) {
          // Every turn brings its own settings, so this counts even if Codex cannot be told now.
          this.config.stance = before
          await within(this.applySettings(), STOP_MS)
          throw error
        }
        this.emit({ type: 'config', patch: { stance: chosen } })
      },
    })
  }

  /** Questions that do not stop the agent. The answer is an ordinary message. */
  private askLater(asked: { title: string; options?: string[] | null }[]): void {
    const questions = asked.map(({ title, options }, index): Question => ({
      id: String(index),
      text: title,
      multiSelect: false,
      options: (options ?? []).map((label) => ({ label })),
      allowText: true,
    }))
    this.addRequest({
      threadId: this.threadId,
      request: { id: randomUUID(), createdAt: Date.now(), standing: true, kind: 'question', title: questionTitle(questions), questions },
      respond: async ({ answers, message }) => {
        const given = questions.map(({ id, text }) => ({ text, answer: toList(answers?.[id]).join(', ') })).filter(({ answer }) => answer)
        const lines = given.length === 1 && questions.length === 1 ? [given[0]?.answer] : given.map(({ text, answer }) => `${text}\n${answer}`)
        const reply = [...lines, message?.trim()].filter(Boolean).join('\n\n')
        if (reply) await this.say(reply)
      },
    })
  }

  /* ---------------------------------------------------------- output */

  notice(level: 'info' | 'warning' | 'error', text: string): void {
    this.emit({ type: 'transcript', op: { op: 'upsert', item: { type: 'notice', id: randomUUID(), at: Date.now(), level, text } } })
  }

  private emit(event: EngineEvent): void {
    if (this.state !== 'closed') this.out.emit(event)
  }

  private emitAll(events: EngineEvent[]): void {
    for (const event of events) this.emit(event)
  }
}

const FEATURE_CHANGES = new Set(['skills/changed', 'account/updated', 'account/login/completed', 'mcpServer/startupStatus/updated', 'mcpServer/oauthLogin/completed'])

function toUserInput({ text, images }: Pick<OrderInput, 'text' | 'images'>): UserInput[] {
  return [
    ...(images ?? []).map(({ mediaType, data }) => ({ type: 'image' as const, url: `data:${mediaType};base64,${data}` })),
    ...(text ? [{ type: 'text' as const, text, text_elements: [] as [] }] : []),
  ]
}

/** Waits for a promise, but not for longer than given. Never rejects. */
async function within(promise: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined
  await Promise.race([promise.catch(() => {}), new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)))])
  clearTimeout(timer)
}
