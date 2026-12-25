import { randomUUID } from 'node:crypto'
import { stat } from 'node:fs/promises'
import type { EngineAdapter, EngineEvent, EngineSession } from '@shared/engine'
import type {
  ActionResult, EngineId, EngineTenure, Escort, ImageInput, OrderSource, PendingRequest, QueuedOrder, RequestResponse,
  Settings, TranscriptItem, TranscriptOp, TurnOutcome, Unit, UnitConfig, Usage,
} from '@shared/types'
import { excerpt } from '@shared/util'
import { deferred, guard, messageOf, sleep, SupersededError, TimeoutError, type Deferred } from './async'
import { findAsk } from './closing'
import { describeAnswer, describeEnding, describeLostAnswer, describeRequest, describeStall, describeWait, type Wording } from './describe'
import { recentCommits, survey, type Survey } from './git'
import { CARRY_ON, DECISION_PREFIX, withBrief, writeBrief, type BriefInput } from './handoff'
import { classifyEnding, HOLDS_QUEUE, isStalled, loopKey, openTodos, SETTLED_BY_ORDERS, supersededBy, type LoopBook, type Resolution } from './loops'
import type { StoredUnit } from './store'
import { Transcript } from './transcript'

/** How long engines may take before the realm goes on without them, in milliseconds. */
export interface Timeouts {
  probe: number
  /** How long opening the realm waits for the first probes. */
  firstProbe: number
  open: number
  send: number
  interrupt: number
  respond: number
  /** Features, sessions, configuration. */
  query: number
  act: number
  close: number
  /** For a 'turn-ended' after an acknowledged interrupt, and for a 'turn-started' after a late steer. */
  grace: number
}

export const DEFAULT_TIMEOUTS: Timeouts = {
  probe: 20_000, firstProbe: 2_000, open: 90_000, send: 60_000, interrupt: 10_000, respond: 30_000,
  query: 30_000, act: 600_000, close: 5_000, grace: 1_500,
}

/** What a unit needs from the realm around it. */
export interface UnitHost {
  readonly loops: LoopBook
  readonly timeouts: Timeouts
  now(): number
  settings(): Settings
  /** Throws when there is none. */
  adapter(id: EngineId): EngineAdapter
  engineName(id: EngineId): string
  /** `urgent` when a crash right now must not undo it. */
  changed(urgent?: boolean): void
  /** For changes too frequent and too unimportant to save. */
  touched(): void
  transcript(unitId: string, op: TranscriptOp): void
  toast(level: 'info' | 'error', text: string, unitId?: string): void
  featuresChanged(unitId: string): void
  orderGiven(): void
  used(delta: Usage): void
  /** A turn is over, whatever comes next. */
  turnOver(unit: UnitActor): void
  log(message: string): void
}

interface ActiveTurn {
  startedAt: number
  /** Transcript position of the first item that belongs to it. */
  from: number
  /** The user, or a swap, is stopping it. */
  stopping: boolean
  /** Settles once the turn is over. */
  over: Deferred<void>
  tokens: number
  costUsd?: number
}

interface FinishedTurn {
  outcome: TurnOutcome
  byUser: boolean
  startedAt: number
  from: number
  error?: string
}

/** A standing request this soon after a turn belongs to it and replaces its report. */
const JUST_AFTER = 5_000

/** An order on its way into the engine. */
interface Sending {
  order: QueuedOrder
  /** Sent into a turn that was already running. */
  steer: boolean
  accepted: Deferred<void>
}

/** Finished helpers shown on a unit; older ones are dropped. */
const MAX_FINISHED_ESCORTS = 12

const SILENT_EVENTS: ReadonlySet<EngineEvent['type']> = new Set(['features-changed', 'session', 'config', 'context'])

/**
 * One unit: its state, its engine session and the orders on their way to it.
 *
 * Orders travel through `outbox` one at a time, so they arrive in the order they were given no matter how
 * long the session takes to open. The unit's `queue` holds orders for later turns.
 *
 * Every session belongs to an epoch. Whatever an engine reports after its epoch has passed is ignored,
 * which is how late events from closed, crashed or timed-out sessions are kept out.
 */
export class UnitActor {
  readonly unit: Unit
  private transcript = new Transcript()
  private loading: Promise<void> | undefined

  private session: EngineSession | undefined
  /** `config` is what the engine was told to start with. */
  private opening: { result: Promise<EngineSession>; abort: Deferred<never>; config: UnitConfig; died?: Error } | undefined
  private epoch = 0
  /** Epoch of a session that is being closed, while no other has been opened. */
  private leaving: number | undefined
  /** Settles once the engine's own terminal has let go of the session. */
  private terminal: Deferred<void> | undefined
  private gone = deferred()
  /** Transcript length when the session was opened; engines may reuse ids from before that. */
  private sessionStart = 0
  private aliases = new Map<string, string>()

  private outbox: QueuedOrder[] = []
  private undelivered: Set<string>
  private pumping = false
  private sending: Sending | undefined
  private turn: ActiveTurn | undefined
  /** A turn that ended while an order was on its way into it; whether it was the last word is not known yet. */
  private undecided: FinishedTurn | undefined
  /** Where output began that arrived outside a turn. */
  private strayFrom: number | undefined

  /** Answers on their way: request id -> what was answered. */
  private answering = new Map<string, string>()
  /** Requests whose answer the engine has turned down once. */
  private refused = new Set<string>()
  /** The last turn that opened a report or reply loop. */
  private reported: { turn: FinishedTurn; kind: 'report' | 'reply'; at: number } | undefined
  /** A turn whose report gave way to a standing request, in case that request goes away unanswered. */
  private unreported: FinishedTurn | undefined
  /** Runs once a settled standing request has had time to start a turn. */
  private lull: NodeJS.Timeout | undefined
  private resolved = new Set<string>()
  private brief: StoredUnit['brief']
  private acceptedTodos: string | undefined
  private failed = false
  /** The queue waits for the user's next order, or for being let go. */
  private held: boolean
  private swapping = false
  /** What to go back to if a swap does not work out, or is cut short by a crash. */
  private beforeSwap: Pick<Unit, 'engine' | 'config' | 'context' | 'suggestion' | 'tenures'> | undefined
  private disposed = false
  /** After the computer slept, silence is counted from here. */
  private quietSince = 0

  constructor(
    stored: StoredUnit,
    private readonly host: UnitHost,
    private readonly readTranscript: () => Promise<TranscriptItem[]>,
  ) {
    this.unit = stored.unit
    this.undelivered = new Set(stored.undelivered)
    this.brief = stored.brief
    this.acceptedTodos = stored.acceptedTodos
    this.held = stored.unit.queue.length > 0
  }

  get id(): string {
    return this.unit.id
  }

  /** Something is going on, or about to. A standing request does not count: the engine is free to work. */
  get busy(): boolean {
    return this.turn !== undefined || this.undecided !== undefined || this.outbox.length > 0 || this.swapping || this.heldUp
  }

  /** The engine cannot go on without an answer. */
  private get heldUp(): boolean {
    return this.unit.requests.some((request) => !request.standing)
  }

  private get standing(): boolean {
    return this.unit.requests.some((request) => request.standing)
  }

  /** A helper that works on in the background. It lives and dies with the engine's process. */
  get helper(): Escort | undefined {
    return this.unit.escorts.find((escort) => escort.status === 'working')
  }

  get tenure(): EngineTenure {
    return this.unit.tenures.at(-1)!
  }

  get canTakeWork(): boolean {
    return !this.busy && !this.failed && !this.disposed && !this.unit.inTerminal && this.unit.requests.length === 0
  }

  stored(): StoredUnit {
    return {
      unit: { ...this.unit, ...this.beforeSwap, inTerminal: undefined, queue: [...this.outbox, ...this.unit.queue] },
      undelivered: [...this.outbox.map((order) => order.id), ...this.undelivered],
      brief: this.brief,
      acceptedTodos: this.acceptedTodos,
      busy: this.busy || (this.unit.inTerminal && !this.held && this.undelivered.size > 0) || (this.lull !== undefined && (this.unreported !== undefined || this.unit.queue.length > 0)),
    }
  }

  /** Loads the transcript. Everything that touches it waits for this first. */
  ready(): Promise<void> {
    this.loading ??= (async () => {
      this.transcript = new Transcript(await this.readTranscript())
      for (const op of this.transcript.settle(true)) this.record(op)
    })()
    return this.loading
  }

  async items(flush: () => void): Promise<TranscriptItem[]> {
    await this.ready()
    // Ops still on their way out are already in the list; sent later, they would be applied twice.
    flush()
    return this.transcript.all()
  }

  /** Fills a new unit's transcript. */
  adopt(items: readonly TranscriptItem[]): void {
    this.record({ op: 'reset', items: items.map((item) => ('streaming' in item && item.streaming ? { ...item, streaming: false } : item)) })
    for (const op of this.transcript.settle(true)) this.record(op)
    const last = items.findLast((item) => item.type === 'user')
    if (last?.type === 'user') this.unit.objective = excerpt(last.text)
  }

  /* ---------------------------------------------------------- orders */

  /**
   * whenBusy 'steer' while the unit waits for an answer: the order is kept back and goes into the running
   * turn as soon as the last request is dealt with. It never counts as an answer, so that no order can
   * approve something by accident. A standing request holds nothing back: the order goes ahead, and it is up
   * to the engine to say whether that settles the request. Only what the user is not looking at right now,
   * the queue and the backlog, waits for it, since going ahead usually discards the question.
   */
  order(text: string, images: ImageInput[] | undefined, via: OrderSource, whenBusy: 'steer' | 'queue'): void {
    if (text.trim() === '' && !images?.length) {
      // An empty order means "go on" to a unit whose queue is held back.
      if (this.busy || this.unit.queue.length === 0) throw new Error('There is nothing in that order.')
      if (this.standing) throw new Error(`${this.unit.name} is still waiting for ${describeWait(this.unit.requests[0]!)}.`)
      this.requireSession()
      this.releaseQueue()
      return
    }
    const order: QueuedOrder = { id: randomUUID(), text, ...(images?.length ? { images } : {}), createdAt: this.host.now() }
    this.host.orderGiven()
    if (this.unit.inTerminal) {
      // Goes out when the terminal closes, except for what was to wait for the order before it.
      if (whenBusy === 'steer' || this.undelivered.size === 0) this.undelivered.add(order.id)
      this.held = false
    }
    if (this.unit.inTerminal || (this.busy && whenBusy === 'queue') || (this.standing && via === 'backlog')) {
      this.unit.queue.push(order)
      this.update(true)
      return
    }
    this.dispatch([order], via)
  }

  /** Starts on the queue without a new order. */
  releaseQueue(): void {
    if (this.undelivered.size > 0) this.dispatch([], 'queue')
    else this.dispatch(this.unit.queue.splice(0, 1), 'queue')
  }

  unqueue(orderId: string): void {
    const at = this.unit.queue.findIndex((order) => order.id === orderId)
    if (at < 0) throw new Error(`${this.unit.name} has already received that order.`)
    this.unit.queue.splice(at, 1)
    this.undelivered.delete(orderId)
    this.update(true)
  }

  private dispatch(orders: readonly QueuedOrder[], via: OrderSource): void {
    const { unit, host } = this
    const overdue = unit.queue.filter((order) => this.undelivered.has(order.id))
    unit.queue = unit.queue.filter((order) => !this.undelivered.has(order.id))
    this.undelivered.clear()

    this.closeLoops(SETTLED_BY_ORDERS, { how: 'ordered', by: 'you' })
    this.unreported = undefined
    this.failed = false
    delete unit.error
    delete unit.suggestion
    unit.lastActivityAt = host.now()
    for (const order of [...overdue, ...orders]) {
      // Orders that failed to arrive the first time are in the transcript already; same id, same item.
      if (!this.transcript.get(order.id)) {
        this.record({ op: 'upsert', item: { id: order.id, at: host.now(), type: 'user', text: order.text, images: order.images, via } })
      }
      if (order.text.trim() !== '' && order.text !== CARRY_ON) unit.objective = excerpt(order.text)
      this.outbox.push(order)
    }
    this.update(true)
    void this.pump()
  }

  /** Whether the engine may be given an order right now. */
  private get open(): boolean {
    return !this.disposed && !this.swapping && !this.unit.inTerminal && !this.turn?.stopping && !this.heldUp
  }

  private async pump(): Promise<void> {
    if (this.pumping) return
    this.pumping = true
    try {
      while (this.outbox.length > 0 && this.open) await this.sendNext(this.outbox[0]!)
    } catch (error) {
      this.host.log(`${this.unit.name}: ${messageOf(error)}`)
      this.breakDown(messageOf(error))
    } finally {
      this.pumping = false
    }
    this.update()
  }

  private async sendNext(order: QueuedOrder): Promise<void> {
    let session: EngineSession
    try {
      session = await this.ensureSession()
    } catch (error) {
      if (!(error instanceof SupersededError)) this.breakDown(messageOf(error), { start: true })
      return
    }
    // Things may have changed while the session was opening.
    if (this.session !== session || !this.open || this.outbox[0] !== order) return

    const { gone, epoch, brief } = this
    const steer = this.turn !== undefined
    if (!this.turn) this.beginTurn()
    const sending: Sending = { order, steer, accepted: deferred() }
    this.sending = sending
    this.update()

    const text = brief ? withBrief(brief.text, order.text) : order.text
    let failure: unknown
    try {
      await guard(
        () => Promise.race([session.send({ id: order.id, text, images: order.images }), sending.accepted.promise, gone.promise]),
        this.host.timeouts.send,
        `${this.host.engineName(this.unit.engine)} did not take the order.`,
      )
    } catch (error) {
      failure = error
    }
    if (epoch !== this.epoch) return
    if (this.sending === sending) this.sending = undefined
    // Accepted by way of 'turn-started': already dealt with.
    if (this.outbox[0] !== order) return this.settleUndecided()

    if (failure === undefined || (steer && failure instanceof TimeoutError)) {
      // An engine that sits on a steer for this long still has it; sending it again would double it.
      this.delivered(order)
      return this.settleUndecided()
    }
    if (steer && this.undecided) {
      // Too late for the turn it was meant for. It opens the next one instead.
      this.undecided = undefined
      return
    }
    if (steer && this.turn) {
      // The engine cannot be steered now. Everything not sent yet waits for the end of the turn, in order.
      this.unit.queue.unshift(...this.outbox)
      for (const kept of this.outbox) this.undelivered.add(kept.id)
      this.outbox = []
      this.host.toast('info', `${this.unit.name} cannot be interrupted with new orders right now; yours follows when this turn is over.`, this.id)
      this.update(true)
      return
    }
    const waits = this.waits()
    await this.dropSession()
    this.breakDown(messageOf(failure), { waits })
  }

  private delivered(order: QueuedOrder): void {
    if (this.outbox[0] === order) this.outbox.shift()
    this.brief = undefined
    this.held = false
    this.host.changed(true)
  }

  /**
   * After an order went into a turn that ended meanwhile: a new turn starts if the engine kept the order for
   * later, and otherwise the order was part of the turn that ended.
   */
  private async settleUndecided(): Promise<void> {
    if (!this.undecided || this.outbox.length > 0) {
      this.undecided = undefined
      return
    }
    await Promise.race([sleep(this.host.timeouts.grace), this.gone.promise])
    const finished = this.undecided
    this.undecided = undefined
    if (finished && !this.turn && !this.disposed) {
      if (this.outbox.length === 0) this.afterTurn(finished)
      this.host.turnOver(this)
    }
  }

  /** Puts orders no engine has taken back where the user can see them. They go first next time. */
  private holdOutbox(): void {
    this.unit.queue.unshift(...this.outbox)
    for (const order of this.outbox) this.undelivered.add(order.id)
    this.outbox = []
  }

  /* --------------------------------------------------------- session */

  private ensureSession(): Promise<EngineSession> {
    if (this.session) return Promise.resolve(this.session)
    return this.opening?.result ?? this.openSession(this.tenure.sessionId)
  }

  private openSession(resume: string | undefined): Promise<EngineSession> {
    const epoch = ++this.epoch
    const { unit, host } = this
    const adapter = host.adapter(unit.engine)
    const abort = deferred<never>()
    this.gone = deferred()
    this.leaving = undefined
    this.sessionStart = this.transcript.length
    this.aliases.clear()
    this.resolved.clear()
    this.refused.clear()

    const config = { ...unit.config }

    const open = async (): Promise<EngineSession> => {
      if (!(await stat(unit.cwd).then((s) => s.isDirectory(), () => false))) throw new Error(`The directory ${unit.cwd} is gone.`)
      const attempt = (async () =>
        adapter.open(
          { unitId: unit.id, cwd: unit.cwd, config: { ...config }, title: `${unit.name}: ${unit.objective}`, ...(resume ? { resume } : {}) },
          (event) => this.receive(epoch, event),
        ))()
      const check = (): void => {
        if (epoch !== this.epoch) throw new SupersededError('Superseded')
        if (this.opening?.died) throw this.opening.died
      }
      let session: EngineSession
      try {
        session = await guard(() => Promise.race([attempt, abort.promise]), host.timeouts.open, `${adapter.name} did not start in time.`)
        check()
        // Changed by the user while the session was opening. Going on without would let it do more than the user allows.
        while (!sameConfig(unit.config, config)) {
          Object.assign(config, { model: undefined, effort: undefined }, unit.config)
          const { stance, model, effort } = config
          await guard(() => Promise.race([session.configure({ stance, model, effort }), abort.promise]), host.timeouts.query, `${adapter.name} did not take the new settings.`)
          check()
        }
        if (resume && session.sessionId && session.sessionId !== resume && !this.swapping) {
          await this.startOver()
          check()
        }
      } catch (error) {
        // It may still open later, with nobody left to use it.
        attempt.then((late) => late.close()).catch(() => {})
        if (epoch === this.epoch) this.epoch++
        throw error
      }
      this.session = session
      if (session.sessionId) this.tenure.sessionId = session.sessionId
      host.changed(true)
      return session
    }

    const result = open().finally(() => {
      if (this.opening?.abort === abort) this.opening = undefined
      if (!this.disposed) this.update()
    })
    result.catch(() => {})
    this.opening = { result, abort, config }
    this.update()
    return result
  }

  /** The engine no longer had the conversation and began a new one, which has to be told everything. */
  private async startOver(): Promise<void> {
    const name = this.host.engineName(this.unit.engine)
    const items = this.unsent(this.transcript.all())
    if (!items.some((item) => item.type === 'user' || item.type === 'assistant')) return
    const text = this.writeBrief(items, { from: name, resuming: false, git: await this.gitState() })
    this.handOver(this.unit.engine, text)
    this.brief = { text }
  }

  /** Lets go of the session. Nothing it says from now on counts, except for the id to resume it by. */
  private async dropSession(): Promise<void> {
    const { session, opening, epoch } = this
    this.epoch++
    this.session = undefined
    this.opening = undefined
    this.sending = undefined
    this.gone.resolve()
    clearTimeout(this.lull)
    this.lull = undefined
    this.unreported = undefined
    this.reported = undefined
    // Nobody is left to take an answer. Callers tell the user where that is news.
    if (!this.disposed) this.dropRequests('The session was closed')
    opening?.abort.reject(new SupersededError('Superseded'))
    if (!session) return
    this.leaving = epoch
    try {
      await guard(() => session.close(), this.host.timeouts.close, 'timed out')
    } catch (error) {
      this.host.log(`${this.unit.name}: closing the session: ${messageOf(error)}`)
    } finally {
      if (this.leaving === epoch) this.leaving = undefined
    }
  }

  /* ---------------------------------------------------------- events */

  private receive(epoch: number, event: EngineEvent): void {
    const parting = event?.type === 'session' && epoch === this.leaving
    if (!parting && (epoch !== this.epoch || this.disposed)) return
    try {
      this.handle(event)
    } catch (error) {
      this.host.log(`${this.unit.name}: could not handle ${event?.type}: ${messageOf(error)}`)
    }
  }

  private handle(event: EngineEvent): void {
    const { unit, host } = this
    if (!SILENT_EVENTS.has(event.type)) this.signOfLife()
    switch (event.type) {
      case 'session':
        this.tenure.sessionId = event.sessionId
        return host.changed(true)
      case 'transcript':
        return this.receiveOp(event.op)
      case 'activity':
        unit.activity = excerpt(event.text, 120)
        return host.touched()
      case 'request':
        return this.receiveRequest(event.request)
      case 'request-resolved':
        this.resolved.add(event.requestId)
        this.finishRequest(event.requestId, this.answering.has(event.requestId) ? { how: 'answered', by: 'you', note: this.answering.get(event.requestId) } : { how: 'resolved', by: 'agent' })
        return
      case 'todos':
        unit.todos = event.todos
        return host.changed()
      case 'escort': {
        const at = unit.escorts.findIndex((escort) => escort.id === event.escort.id)
        if (at < 0) unit.escorts.push(event.escort)
        else unit.escorts[at] = event.escort
        const finished = unit.escorts.filter((escort) => escort.status !== 'working')
        const surplus = new Set(finished.slice(0, -MAX_FINISHED_ESCORTS))
        if (surplus.size > 0) unit.escorts = unit.escorts.filter((escort) => !surplus.has(escort))
        return host.changed()
      }
      case 'usage': {
        const { usage } = unit
        usage.inputTokens += event.delta.inputTokens
        usage.outputTokens += event.delta.outputTokens
        usage.cachedTokens += event.delta.cachedTokens
        if (event.delta.costUsd !== undefined) usage.costUsd = (usage.costUsd ?? 0) + event.delta.costUsd
        if (this.turn) {
          this.turn.tokens += event.delta.inputTokens + event.delta.outputTokens
          if (event.delta.costUsd !== undefined) this.turn.costUsd = (this.turn.costUsd ?? 0) + event.delta.costUsd
        }
        host.used(event.delta)
        return host.changed()
      }
      case 'context':
        unit.context = event.context
        return host.changed()
      case 'config':
        unit.config = mergeConfig(unit.config, event.patch)
        if (this.opening) Object.assign(this.opening.config, mergeConfig(this.opening.config, event.patch))
        return host.changed()
      case 'suggestion':
        unit.suggestion = event.text || undefined
        return host.changed()
      case 'features-changed':
        return host.featuresChanged(unit.id)
      case 'turn-started':
        return this.turnStarted()
      case 'turn-ended':
        return this.turnEnded(event.outcome, event.error, event.durationMs)
      case 'closed':
        return this.sessionClosed(event.error)
    }
  }

  private signOfLife(): void {
    this.unit.lastActivityAt = this.host.now()
    this.closeLoops(['stalled'], { how: 'resolved', by: 'agent', note: 'Active again' })
  }

  private receiveOp(op: TranscriptOp): void {
    if (!this.turn) this.strayFrom ??= this.transcript.length
    if (op.op === 'reset') {
      // Only this session's part. What earlier engines wrote stays, up to and including the last handoff.
      const handoff = this.transcript.findLast((item) => item.type === 'handoff')
      const kept = handoff ? this.transcript.all().slice(0, this.transcript.positionOf(handoff.id)! + 1) : []
      const known = new Set(kept.map((item) => item.id))
      this.record({ op: 'reset', items: [...kept, ...op.items.filter((item) => !known.has(item.id))] })
      this.sessionStart = 0
      this.aliases.clear()
      const lastOrder = this.transcript.findLast((item) => item.type === 'user')
      const start = lastOrder ? this.transcript.positionOf(lastOrder.id)! + 1 : kept.length
      if (this.turn) this.turn.from = start
      if (this.strayFrom !== undefined) this.strayFrom = start
    } else if (op.op === 'upsert') {
      this.record({ op: 'upsert', item: { ...op.item, id: this.localId(op.item.id) } })
    } else {
      const itemId = this.aliases.get(op.itemId) ?? op.itemId
      if ((this.transcript.positionOf(itemId) ?? 0) >= this.sessionStart) this.record({ ...op, itemId })
    }
  }

  /** Engines that number their items start over with each process; those must not overwrite old items. */
  private localId(id: string): string {
    const alias = this.aliases.get(id)
    if (alias) return alias
    const at = this.transcript.positionOf(id)
    if (at === undefined || at >= this.sessionStart) return id
    const fresh = `${id}~${randomUUID().slice(0, 8)}`
    this.aliases.set(id, fresh)
    return fresh
  }

  private record(op: TranscriptOp): void {
    if (this.transcript.apply(op)) this.host.transcript(this.id, op)
  }

  private notice(level: 'info' | 'warning' | 'error', text: string, id: string = randomUUID()): void {
    this.record({ op: 'upsert', item: { id, at: this.host.now(), type: 'notice', level, text } })
  }

  /* ----------------------------------------------------------- turns */

  private beginTurn(): void {
    this.undecided = undefined
    this.strayFrom = undefined
    this.unreported = undefined
    this.turn = {
      startedAt: this.host.now(),
      from: this.transcript.length,
      stopping: false,
      over: deferred(),
      tokens: 0,
    }
    this.unit.escorts = this.unit.escorts.filter((escort) => escort.status === 'working')
    this.update()
  }

  private turnStarted(): void {
    const { sending } = this
    const fresh = this.turn === undefined
    if (fresh) this.beginTurn()
    // A steer in flight is only confirmed by this when the turn it was meant for is already over.
    if (sending && (fresh || !sending.steer)) {
      this.sending = undefined
      this.delivered(sending.order)
      sending.accepted.resolve()
    }
    this.update()
  }

  private turnEnded(outcome: TurnOutcome, error?: string, durationMs?: number): void {
    const { turn, host } = this
    // A turn nobody announced still counts if it left something to read.
    const from = turn?.from ?? this.strayFrom
    if (from === undefined) return
    const output = this.transcript.from(from)
    this.turn = undefined
    this.strayFrom = undefined
    for (const op of this.transcript.settle(false)) this.record(op)
    if (outcome === 'error' && error && !output.some((item) => item.type === 'notice' && item.level === 'error')) this.notice('error', error)
    if (output.at(-1)?.type !== 'turn-end') {
      this.record({
        op: 'upsert',
        item: {
          id: randomUUID(), at: host.now(), type: 'turn-end', outcome,
          durationMs: durationMs ?? (turn ? host.now() - turn.startedAt : undefined),
          ...(turn && turn.tokens > 0 ? { tokens: turn.tokens } : {}),
          ...(turn?.costUsd !== undefined ? { costUsd: turn.costUsd } : {}),
        },
      })
    }
    const byUser = turn?.stopping ?? false
    // A turn that is over has nothing left to ask, except for what stands and what helpers that work on want.
    const helpers = new Set(this.unit.escorts.filter((escort) => escort.status === 'working').map((escort) => escort.id))
    for (const request of [...this.unit.requests]) {
      if (!request.standing && (!request.escortId || !helpers.has(request.escortId))) this.finishRequest(request.id, { how: 'resolved', by: byUser ? 'you' : 'agent' })
    }
    this.unit.activity = ''
    turn?.over.resolve()

    const finished: FinishedTurn = { outcome, byUser, startedAt: turn?.startedAt ?? host.now(), from, error }
    if (this.sending && outcome !== 'error') {
      this.undecided = finished
      this.update(true)
    } else {
      this.afterTurn(finished)
    }
    host.turnOver(this)
  }

  private afterTurn(turn: FinishedTurn): void {
    if (turn.outcome === 'error' && !turn.byUser) {
      // Sending more into a broken engine would only use the orders up.
      this.sending = undefined
      this.holdOutbox()
    } else if (!this.swapping && this.outbox.length > 0) {
      this.update(true)
      void this.pump()
      return
    }
    this.conclude(turn)
  }

  /**
   * Goes on with the queue, or opens the loop the turn has earned. Queued orders were written before the turn
   * ended, so they are no answer to a question, a failure or an interruption.
   */
  private conclude(turn: FinishedTurn): void {
    const { unit, host } = this
    const closing = this.transcript.from(turn.from).findLast((item) => item.type === 'assistant' && !item.escortId && item.text.trim() !== '')
    const text = closing?.type === 'assistant' ? closing.text : undefined
    const ask = text === undefined ? undefined : findAsk(text)
    const kind = classifyEnding({ ...turn, todos: unit.todos, acceptedTodos: this.acceptedTodos, ask })
    // The request is what the turn led up to, and one thing to look at is enough.
    const covered = this.standing && !this.swapping && (kind === 'report' || kind === 'reply')
    if (turn.byUser) this.held = true
    const holds = this.held || (kind !== undefined && !covered && HOLDS_QUEUE.includes(kind))
    // Orders the engine turned down were not meant to wait; the rest of the queue lets questions go first.
    if (!holds && !this.swapping && (this.undelivered.size > 0 || (unit.queue.length > 0 && !this.standing))) return this.releaseQueue()

    if (kind) {
      const wording = describeEnding(kind, unit, { error: turn.error, ask, closing: text, held: unit.queue.length })
      host.loops.close((loop) => loop.unitId === this.id && supersededBy(kind).includes(loop.kind) && loop.openedAt < turn.startedAt, {
        how: 'resolved', by: 'agent', note: 'A newer turn has ended since',
      })
      if (covered) this.unreported = turn
      else {
        if (kind === 'report' || kind === 'reply') this.reported = { turn, kind, at: host.now() }
        this.openLoop(kind, wording)
      }
    }
    this.update(true)
  }

  /**
   * After a standing request is gone. Answering usually starts a turn, which may take a moment to show; only
   * when nothing comes does the unit go on with its queue, or with the report the request had replaced.
   */
  private awaitLull(): void {
    clearTimeout(this.lull)
    this.lull = setTimeout(() => {
      this.lull = undefined
      if (this.disposed || this.busy || this.failed || this.unit.requests.length > 0 || this.answering.size > 0) return
      const { unreported } = this
      this.unreported = undefined
      if (unreported) this.conclude(unreported)
      else if (this.unit.queue.length > 0 && !this.held) this.releaseQueue()
    }, this.host.timeouts.grace)
  }

  private openLoop(kind: 'error' | 'unfinished' | 'reply' | 'report' | 'stalled', wording: Wording): void {
    if (HOLDS_QUEUE.includes(kind)) this.held = true
    this.host.loops.open({ key: loopKey.unit(kind, this.id), kind, cityId: this.unit.cityId, unitId: this.id, ...wording }, { news: true })
    this.host.changed(true)
  }

  private closeLoops(kinds: readonly string[], resolution: Resolution): void {
    const closed = this.host.loops.close((loop) => loop.unitId === this.id && kinds.includes(loop.kind), resolution)
    if (closed.length > 0) this.host.changed(true)
  }

  /** The engine is of no use right now: keep what it has not taken and tell the user. */
  private breakDown(error: string, context: { start?: boolean; waits?: string } = {}): void {
    const { unit, host } = this
    const turn = this.turn
    this.turn = undefined
    this.undecided = undefined
    turn?.over.resolve()
    if (this.disposed) return
    this.holdOutbox()
    this.failed = true
    unit.error = error
    unit.activity = ''
    this.notice('error', error)
    if (turn) this.record({ op: 'upsert', item: { id: randomUUID(), at: host.now(), type: 'turn-end', outcome: 'error', durationMs: host.now() - turn.startedAt } })
    const wording = describeEnding('error', unit, { error, held: unit.queue.length })
    if (context.waits) wording.detail = `It was waiting for ${context.waits}, which can no longer be answered there; tell it with your next order. ${wording.detail}`.trim()
    if (context.start) wording.title = `${unit.name} could not start ${host.engineName(unit.engine)}: ${excerpt(error, 100)}`
    this.openLoop('error', wording)
    this.update(true)
  }

  private sessionClosed(error?: string): void {
    const { unit, host } = this
    if (this.opening && !this.session) {
      this.opening.died = new Error(error ?? `${host.engineName(unit.engine)} quit while starting.`)
      this.opening.abort.reject(this.opening.died)
      return
    }
    const cutOff = this.turn !== undefined || this.undecided !== undefined || unit.requests.length > 0 || unit.escorts.some((e) => e.status === 'working')
    const byUser = this.turn?.stopping ?? false
    const doing = unit.activity
    const waits = this.waits()
    const lost = this.waits(true)
    this.dropRequests('The engine quit')
    void this.dropSession()
    this.stopEscorts()
    for (const op of this.transcript.settle(true)) this.record(op)

    if (byUser) {
      this.turnEnded('interrupted')
      this.reportLostQuestion(lost)
    } else if (cutOff || error) {
      const name = host.engineName(unit.engine)
      this.breakDown(error ?? `${name} quit unexpectedly${doing ? ` while: ${doing}` : ''}.`, { waits })
      if (cutOff) host.turnOver(this)
    } else if (this.outbox.length > 0) {
      // Quit between two orders. The next one wakes it again.
      void this.pump()
    }
    this.update(true)
  }

  private stopEscorts(): void {
    const endedAt = this.host.now()
    this.unit.escorts = this.unit.escorts.map((escort) => (escort.status === 'working' ? { ...escort, status: 'stopped', endedAt } : escort))
  }

  /** Opens a loop when a working unit has been silent for too long. */
  checkPulse(): void {
    const { unit, host } = this
    if (unit.status !== 'working') return
    const lastSign = Math.max(unit.lastActivityAt, this.quietSince)
    if (!isStalled(lastSign, host.now(), host.settings().stallMinutes)) return
    const running = this.transcript.findLast((item) => item.type === 'tool' && item.status === 'running') ?? this.transcript.findLast((item) => item.type === 'tool')
    const wording = describeStall(unit, host.now(), lastSign, running)
    const known = host.loops.byKey(loopKey.unit('stalled', this.id))
    if (known) host.loops.reword(known.id, wording.title, wording.detail)
    else this.openLoop('stalled', wording)
    host.touched()
  }

  /** The user looked at the silence, or the computer slept: start counting again. */
  restartPulse(): void {
    this.quietSince = this.host.now()
  }

  /* -------------------------------------------------------- requests */

  private receiveRequest(request: PendingRequest): void {
    // Resolved before it was announced: it would never close again.
    if (this.resolved.has(request.id)) return
    const { unit, host } = this
    const at = unit.requests.findIndex((other) => other.id === request.id)
    if (at < 0) unit.requests.push(request)
    else unit.requests[at] = request
    host.loops.open({
      key: loopKey.request(unit.id, request.id), kind: request.kind, cityId: unit.cityId, unitId: unit.id, requestId: request.id,
      ...describeRequest(unit, request),
      // Nobody is stopped by a standing request.
      ...(request.standing ? { weight: 'attention' } : {}),
    })
    const { reported } = this
    if (request.standing && reported && !this.busy && host.now() - reported.at <= JUST_AFTER) {
      this.reported = undefined
      this.unreported = reported.turn
      this.closeLoops([reported.kind], { how: 'resolved', by: 'agent', note: 'A request took its place' })
    }
    this.update(true)
  }

  /** What the user is being waited for, as in "waiting for ...". */
  private waits(standingOnly = false): string {
    return this.unit.requests.filter((request) => request.standing || !standingOnly).map(describeWait).join('; ')
  }

  /** The user stopped the turn, but the question that stood beside it was not theirs to lose. */
  private reportLostQuestion(lost: string): void {
    if (!lost || this.swapping) return
    this.openLoop('error', {
      title: `${this.unit.name} had to be stopped by force while waiting for ${excerpt(lost, 120)}`,
      detail: 'That can no longer be answered there; tell it with your next order.',
    })
  }

  /** For requests that nobody can answer any more. */
  private dropRequests(note: string): void {
    const { unit, host } = this
    if (unit.requests.length === 0) return
    for (const request of unit.requests) host.loops.closeKey(loopKey.request(unit.id, request.id), { how: 'resolved', by: 'agent', note })
    unit.requests = []
    host.changed(true)
  }

  /** The user wants to hear no more of a request that does not hold the engine up. */
  dismiss(requestId: string, note?: string): void {
    const request = this.unit.requests.find((other) => other.id === requestId)
    if (!request?.standing) throw new Error('This needs an answer; the agent is waiting for it.')
    this.resolved.add(requestId)
    this.finishRequest(requestId, { how: 'dismissed', by: 'you', ...(note ? { note } : {}) })
  }

  private finishRequest(requestId: string, resolution: Resolution): void {
    const { unit, host } = this
    const request = unit.requests.find((other) => other.id === requestId)
    host.loops.closeKey(loopKey.request(unit.id, requestId), resolution)
    if (!request) return
    unit.requests = unit.requests.filter((other) => other !== request)
    if (request.standing) {
      if (resolution.by === 'you') this.unreported = undefined
      if (!this.swapping) this.awaitLull()
    }
    this.update(true)
    // Orders may have been waiting for this.
    if (this.outbox.length > 0) void this.pump()
  }

  async respond(requestId: string, response: RequestResponse): Promise<void> {
    const { unit, session, host } = this
    const request = unit.requests.find((other) => other.id === requestId)
    if (!request || !session) throw new Error(`${unit.name} is no longer waiting for that.`)
    if (this.answering.has(requestId)) throw new Error('That answer is already on its way.')
    if (request.kind === 'permission' || request.kind === 'plan') {
      const { options } = request
      if (options.length > 0 && !options.some((option) => option.id === response.optionId)) throw new Error('Choose one of the options.')
    }
    const { note, remark } = describeAnswer(request, response)
    const { gone, epoch } = this
    const engine = host.engineName(unit.engine)
    this.answering.set(requestId, note)
    try {
      const quit = gone.promise.then(() => Promise.reject(new Error(`${engine} quit before the answer arrived.`)))
      await guard(() => Promise.race([session.respond(requestId, response), quit]), host.timeouts.respond, `${engine} did not take the answer.`)
    } catch (error) {
      if (this.resolved.has(requestId) && !this.disposed) {
        // The request went with the answer, but what the answer was to set off has failed.
        if (remark) this.notice('info', remark, `${DECISION_PREFIX}${randomUUID()}`)
        this.openLoop('error', describeLostAnswer(unit, request, note, messageOf(error)))
        throw error
      }
      if (epoch !== this.epoch) throw error
      // If the engine moved on by itself there is nothing left to answer.
      if (!unit.requests.some((other) => other.id === requestId)) return
      if (request.standing && (error instanceof TimeoutError || this.refused.has(requestId))) await this.giveUpOn(request, note, messageOf(error))
      else this.refused.add(requestId)
      throw error
    } finally {
      this.answering.delete(requestId)
      // If the request was reported as resolved along the way, the wait for a turn starts only now.
      if (request.standing && epoch === this.epoch && !this.disposed && !unit.requests.some((other) => other.id === requestId)) this.awaitLull()
    }
    if (this.disposed) return
    this.signOfLife()
    if (remark) this.notice('info', remark, `${DECISION_PREFIX}${randomUUID()}`)
    this.finishRequest(requestId, { how: 'answered', by: 'you', note })
  }

  /**
   * A blocking request ends with its turn, which the user can always interrupt. A standing one has no such way
   * out, so when the engine keeps failing to take the answer, the request makes way for an error.
   */
  private async giveUpOn(request: PendingRequest, note: string, error: string): Promise<void> {
    if (this.turn) {
      this.dismiss(request.id)
      this.openLoop('error', describeLostAnswer(this.unit, request, note, error))
      return
    }
    const waits = this.waits()
    // It does not react, so it is not kept. The next order resumes the conversation in a new process.
    await this.dropSession()
    this.breakDown(error, { waits })
  }

  /* -------------------------------------------------------- controls */

  async interrupt(): Promise<void> {
    if (this.swapping) throw new Error(`${this.unit.name} is changing engines.`)
    if (this.opening && !this.session) {
      // Nothing has been sent yet, so stopping means the orders on their way are called off.
      this.outbox = []
      this.turn = undefined
      await this.dropSession()
      this.record({ op: 'upsert', item: { id: randomUUID(), at: this.host.now(), type: 'turn-end', outcome: 'interrupted' } })
      this.afterTurn({ outcome: 'interrupted', byUser: true, startedAt: this.host.now(), from: this.transcript.length })
      return
    }
    await this.stopTurn()
  }

  /** Ends the running turn, by force if the engine does not cooperate. */
  private async stopTurn(): Promise<void> {
    const { turn, session, host } = this
    if (!turn || turn.stopping) return turn?.over.promise
    turn.stopping = true
    this.closeLoops(['stalled'], { how: 'resolved', by: 'you' })
    this.update()
    const stopped = (): boolean => this.turn !== turn
    let lost = ''
    try {
      if (session) await guard(() => Promise.race([session.interrupt(), turn.over.promise]), host.timeouts.interrupt, 'timed out')
      if (!stopped()) await Promise.race([turn.over.promise, sleep(host.timeouts.grace)])
    } catch (error) {
      if (stopped()) return
      host.log(`${this.unit.name}: interrupting: ${messageOf(error)}`)
      lost = this.waits(true)
      // It resumes from disk with the next order.
      await this.dropSession()
      this.stopEscorts()
      for (const op of this.transcript.settle(true)) this.record(op)
    }
    if (!stopped()) this.turnEnded('interrupted')
    this.reportLostQuestion(lost)
  }

  async configure(patch: Partial<UnitConfig>): Promise<void> {
    const { unit, session, host } = this
    const next = mergeConfig(unit.config, patch)
    if (session) await guard(() => session.configure(patch), host.timeouts.query, `${host.engineName(unit.engine)} did not take the change.`)
    unit.config = next
    this.update(true)
  }

  async act(actionId: string, args: Record<string, string | boolean>): Promise<ActionResult> {
    const { unit, host } = this
    if (this.swapping) throw new Error(`${unit.name} is changing engines.`)
    this.requireSession()
    let session: EngineSession
    try {
      session = await this.ensureSession()
    } catch (error) {
      throw error instanceof SupersededError ? new Error(`${unit.name} was stopped.`) : error
    }
    if (this.busy) {
      const features = await guard(() => session.features(), host.timeouts.query, 'timed out').catch(() => undefined)
      const action = features?.actions.find((other) => other.id === actionId)
      if (action?.needsIdle && this.busy) throw new Error(`${action.label} has to wait until ${unit.name} is done.`)
    }
    const result = await guard(() => session.act(actionId, args), host.timeouts.act, 'That took too long.')
    if (result.rewoundToItemId !== undefined) {
      this.rewind(result.rewoundToItemId)
      // Before the first message there is no conversation, and the old one must not come back.
      if (this.session === session) this.tenure.sessionId = session.sessionId
    }
    return result
  }

  private rewind(itemId: string): void {
    const at = this.transcript.positionOf(this.aliases.get(itemId) ?? itemId)
    if (at === undefined) return
    this.record({ op: 'reset', items: this.transcript.all().slice(0, at) })
    this.sessionStart = Math.min(this.sessionStart, at)
    this.unreported = undefined
    this.reported = undefined
    if (this.turn) this.turn.from = Math.min(this.turn.from, at)
    // Whatever the removed turns left open went with them.
    this.closeLoops(SETTLED_BY_ORDERS, { how: 'resolved', by: 'you', note: 'Rewound' })
    this.update(true)
  }

  /** The user has seen a loop of this unit and wants no more of it. */
  acknowledged(kind: string): void {
    if (kind === 'error') {
      this.failed = false
      delete this.unit.error
    } else if (kind === 'unfinished') {
      this.acceptedTodos = openTodos(this.unit.todos)
    } else if (kind === 'stalled') {
      this.restartPulse()
    }
    this.update(true)
  }

  async features() {
    const { session, unit, host } = this
    const adapter = host.adapter(unit.engine)
    return guard(() => session?.features() ?? adapter.features(unit.cwd), host.timeouts.query, `${adapter.name} did not answer.`)
  }

  /**
   * For the engine's own terminal interface. Two processes writing one session would tear it apart, so an idle
   * session is let go first and picked up again, terminal work included, once the terminal has closed.
   */
  async terminalCommand() {
    const { unit, host } = this
    // Switching back and forth opens one while the process of the last is still on its way out.
    if (this.terminal) await Promise.race([this.terminal.promise, sleep(host.timeouts.close)])
    this.requireSession()
    if (this.busy) throw new Error(`${unit.name} is busy. Interrupt it or wait until it is done, then open the terminal.`)
    if (this.standing) throw new Error(`${unit.name} is waiting for ${describeWait(unit.requests[0]!)}. Deal with that first, then open the terminal.`)
    if (this.helper) throw new Error(`${unit.name}'s helper ${this.helper.name} is still working, and the terminal would stop it. Wait until it is done.`)
    this.terminal = deferred()
    unit.inTerminal = true
    this.update(true)
    try {
      await this.dropSession()
      const adapter = host.adapter(unit.engine)
      const command = await guard(
        () => adapter.terminalCommand({ cwd: unit.cwd, ...(this.tenure.sessionId ? { sessionId: this.tenure.sessionId } : {}) }),
        host.timeouts.query,
        `${adapter.name} did not answer.`,
      )
      return { ...command, cwd: unit.cwd }
    } catch (error) {
      this.terminalClosed()
      throw error
    }
  }

  /** The terminal's process is gone, or never came to be. */
  terminalClosed(): void {
    if (!this.terminal) return
    this.terminal.resolve()
    this.terminal = undefined
    delete this.unit.inTerminal
    if (this.unit.queue.length > 0 && !this.held) this.releaseQueue()
    this.update(true)
  }

  private requireSession(): void {
    if (this.unit.inTerminal) throw new Error(`${this.unit.name} is open in its own terminal. Close that first.`)
  }

  /* ------------------------------------------------------------ swap */

  /**
   * Moving to the engine the unit is on already starts it over in a new session, briefed like any other:
   * the way out when a session cannot be resumed.
   */
  async swap(target: EngineId, config: Partial<UnitConfig> | undefined, carryOn: boolean): Promise<void> {
    const { unit, host } = this
    if (this.swapping) throw new Error(`${unit.name} is already changing engines.`)
    this.requireSession()
    const to = host.adapter(target)
    const from = { name: host.engineName(unit.engine) }
    const wasBusy = this.busy || unit.requests.length > 0
    const inFlight = this.turn || unit.requests.length > 0 ? this.describeWork() : undefined
    const queued = new Set(this.outbox.map((order) => order.id))
    this.swapping = true
    this.held = true
    this.update()
    try {
      if (this.turn) await this.stopTurn()
      for (const request of [...unit.requests]) this.finishRequest(request.id, { how: 'resolved', by: 'you', note: `Moved to ${to.name}` })
      await this.dropSession()
      this.stopEscorts()
      for (const op of this.transcript.settle(true)) this.record(op)

      const { engine, config: oldConfig, context, suggestion, tenures: oldTenures } = unit
      const before = { engine, config: oldConfig, context, suggestion, tenures: oldTenures }
      this.beforeSwap = before
      const now = host.now()
      // If the last brief never arrived, this engine has only seen what it had seen before that brief.
      const seen = this.brief ? this.brief.since : this.transcript.lastId
      const tenures = [...unit.tenures.slice(0, -1), { ...this.tenure, endedAt: now, lastItemId: seen }]
      const earlier = target === unit.engine ? undefined : tenures.findLast((tenure) => tenure.engine === target && tenure.sessionId)
      const missed = earlier?.lastItemId === undefined ? undefined : this.transcript.after(earlier.lastItemId)
      const git = await this.gitState()

      unit.engine = target
      unit.config = mergeConfig({ stance: unit.config.stance }, config ?? {})
      unit.context = undefined
      unit.suggestion = undefined
      const start = (sessionId?: string): Promise<EngineSession> => {
        unit.tenures = [...tenures, { engine: target, startedAt: now, ...(sessionId ? { sessionId } : {}) }]
        return this.openSession(sessionId)
      }
      let resuming = missed !== undefined
      try {
        try {
          await start(resuming ? earlier?.sessionId : undefined)
        } catch (error) {
          if (!resuming || error instanceof TimeoutError || error instanceof SupersededError) throw error
          host.log(`${unit.name}: resuming ${earlier?.sessionId}: ${messageOf(error)}; starting over`)
          resuming = false
          await start()
        }
        if (this.disposed) throw new Error(`${unit.name} was disbanded.`)
        // An engine that lost the old session may begin a new one without a word.
        if (this.tenure.sessionId !== earlier?.sessionId) resuming = false
      } catch (error) {
        await this.dropSession()
        Object.assign(unit, before)
        const reason = messageOf(error)
        if (wasBusy && !this.disposed && this.outbox.length === 0) {
          this.openLoop('error', {
            title: `${unit.name} could not move to ${to.name} and has stopped`,
            detail: `${reason} It is back on ${from.name}.${inFlight ? ` It was stopped in the middle of: ${excerpt(inFlight, 160)}` : ''}`,
          })
        }
        throw new Error(`${unit.name} stays with ${from.name}: ${to.name} could not take over. ${reason}`)
      }

      const items = this.unsent(missed && resuming ? missed : this.transcript.all()).filter((item) => !queued.has(item.id))
      const text = this.writeBrief(items, { from: from.name, resuming, inFlight, git })
      this.handOver(before.engine, text)
      const news = !resuming || missed!.some((item) => item.type !== 'handoff')
      this.brief = news ? { text, since: resuming ? earlier?.lastItemId : undefined } : undefined
      this.beforeSwap = undefined
      this.failed = false
      delete unit.error
      this.closeLoops(['error', 'stalled'], { how: 'resolved', by: 'you', note: `Moved to ${to.name}` })
      this.update(true)
    } finally {
      this.swapping = false
      this.beforeSwap = undefined
      this.update(true)
      // Orders given in the meantime, whichever engine they end up with.
      if (this.outbox.length > 0) void this.pump()
    }
    if (carryOn) this.order(CARRY_ON, undefined, 'text', 'steer')
    else if (this.undelivered.size > 0) this.releaseQueue()
  }

  private async gitState(): Promise<{ survey: Survey; commits: string[] } | undefined> {
    const { cwd } = this.unit
    const found = await survey(cwd).catch(() => undefined)
    return found && { survey: found, commits: await recentCommits(cwd, 5) }
  }

  /** Without the orders that are still to come. */
  private unsent(items: readonly TranscriptItem[]): TranscriptItem[] {
    return items.filter((item) => !this.outbox.some((order) => order.id === item.id))
  }

  private writeBrief(items: readonly TranscriptItem[], context: Pick<BriefInput, 'from' | 'resuming' | 'inFlight' | 'git'>): string {
    const { cwd, objective, todos } = this.unit
    return writeBrief({ items, cwd, objective, todos, ...context })
  }

  private handOver(from: EngineId, brief: string): void {
    this.record({ op: 'upsert', item: { id: randomUUID(), at: this.host.now(), type: 'handoff', from, to: this.unit.engine, brief } })
  }

  private describeWork(): string {
    const { unit } = this
    const tools = this.transcript.from(this.turn?.from ?? 0).filter((item) => item.type === 'tool' && item.status === 'running')
    return [
      unit.activity,
      ...tools.map((item) => (item.type === 'tool' ? `Running ${item.name}: ${item.title}` : '')),
      ...unit.requests.map((request) => `Waiting for the user, not answered: ${request.title}`),
    ].filter(Boolean).join('\n') || 'It was thinking about its next step.'
  }

  /* ----------------------------------------------------------- state */

  private get status(): Unit['status'] {
    if (this.heldUp) return 'waiting'
    if (this.swapping || (this.opening && !this.session)) return 'starting'
    if (this.turn || this.undecided || this.outbox.length > 0) return 'working'
    if (this.standing) return 'waiting'
    if (this.failed) return 'failed'
    return this.session ? 'idle' : 'dormant'
  }

  private update(urgent = false): void {
    if (this.disposed) return
    this.unit.status = this.status
    if (this.unit.status === 'starting') this.unit.activity = `Starting ${this.host.engineName(this.unit.engine)}`
    else if (this.unit.status === 'idle' || this.unit.status === 'dormant') this.unit.activity = ''
    else if (this.unit.activity.startsWith('Starting ')) this.unit.activity = ''
    this.host.changed(urgent)
  }

  async dispose(): Promise<void> {
    this.disposed = true
    await this.dropSession()
  }
}

const sameConfig = (a: UnitConfig, b: UnitConfig): boolean => a.stance === b.stance && a.model === b.model && a.effort === b.effort

/** An explicit `undefined` for model or effort goes back to the engine's default. */
export function mergeConfig(current: UnitConfig, patch: Partial<UnitConfig>): UnitConfig {
  const next: UnitConfig = { ...current }
  if ('model' in patch) next.model = patch.model || undefined
  if ('effort' in patch) next.effort = patch.effort || undefined
  if (patch.stance) next.stance = patch.stance
  return next
}
