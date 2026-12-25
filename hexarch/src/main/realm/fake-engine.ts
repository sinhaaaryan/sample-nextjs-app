import { randomUUID } from 'node:crypto'
import type { EngineAdapter, EngineEvent, EngineSession, EngineSink, OpenOptions, OrderInput } from '@shared/engine'
import type { EngineFeatures, EngineId, EngineStatus, PastSession, PendingRequest, RequestResponse, TranscriptItem, TurnOutcome, UnitConfig } from '@shared/types'

const FEATURES: EngineFeatures = { models: [], stances: [], commands: [], actions: [], agents: [], mcpServers: [] }

/** An engine for tests. It does nothing by itself: tests make its sessions say things. */
export class FakeEngine implements EngineAdapter {
  readonly sessions: FakeSession[] = []
  status: EngineStatus
  past: PastSession[] = []
  history: TranscriptItem[] = []
  disposed = false
  /** Replace any of these to misbehave. */
  onOpen: (session: FakeSession) => Promise<void> | void = () => {}
  onProbe: () => Promise<void> | void = () => {}
  onSend: (session: FakeSession, input: OrderInput) => Promise<void> | void = (session) => {
    if (!session.running) session.start()
  }

  constructor(readonly id: EngineId = 'claude', readonly name = id === 'codex' ? 'Codex' : 'Claude Code') {
    this.status = { id, name: this.name, installed: true, signedIn: true }
  }

  get last(): FakeSession {
    const session = this.sessions.at(-1)
    if (!session) throw new Error(`${this.name} has no session`)
    return session
  }

  async probe(): Promise<EngineStatus> {
    await this.onProbe()
    return this.status
  }

  async open(options: OpenOptions, sink: EngineSink): Promise<EngineSession> {
    const session = new FakeSession(this, options, sink)
    this.sessions.push(session)
    await this.onOpen(session)
    session.sessionId ??= options.resume ?? `${this.id}-session-${this.sessions.length}`
    return session
  }

  async features(): Promise<EngineFeatures> {
    return FEATURES
  }

  async listSessions(): Promise<PastSession[]> {
    return this.past
  }

  async readSession(): Promise<TranscriptItem[]> {
    return this.history
  }

  async terminalCommand({ sessionId }: { sessionId?: string }) {
    return { file: this.id, args: sessionId ? ['--resume', sessionId] : [], env: {} }
  }

  async dispose(): Promise<void> {
    this.disposed = true
  }
}

export class FakeSession implements EngineSession {
  sessionId: string | undefined
  running = false
  closed = false
  interrupts = 0
  readonly sent: OrderInput[] = []
  readonly answers: { requestId: string; response: RequestResponse }[] = []
  readonly configured: Partial<UnitConfig>[] = []
  onInterrupt: () => Promise<void> | void = () => this.end('interrupted')
  onRespond: (requestId: string) => Promise<void> | void = (requestId) => this.emit({ type: 'request-resolved', requestId })
  onAct: EngineSession['act'] = async () => ({})
  onClose: () => Promise<void> | void = () => {}
  actions: EngineFeatures['actions'] = []

  constructor(readonly engine: FakeEngine, readonly options: OpenOptions, readonly emit: (event: EngineEvent) => void) {}

  get texts(): string[] {
    return this.sent.map((input) => input.text)
  }

  start(): void {
    this.running = true
    this.emit({ type: 'turn-started' })
  }

  end(outcome: TurnOutcome = 'completed', error?: string): void {
    this.running = false
    this.emit({ type: 'turn-ended', outcome, error })
  }

  say(text: string, id: string = randomUUID()): void {
    this.emit({ type: 'transcript', op: { op: 'upsert', item: { id, at: Date.now(), type: 'assistant', text } } })
  }

  tool(title: string, extra: Partial<Extract<TranscriptItem, { type: 'tool' }>> = {}): void {
    const item: TranscriptItem = { id: randomUUID(), at: Date.now(), type: 'tool', name: 'Bash', kind: 'command', title, status: 'done', ...extra }
    this.emit({ type: 'transcript', op: { op: 'upsert', item } })
  }

  finish(text: string): void {
    this.say(text)
    this.end()
  }

  ask(command: string, id = `ask-${randomUUID()}`): string {
    const request: PendingRequest = {
      id, createdAt: Date.now(), kind: 'permission', title: command,
      tool: { name: 'Bash', kind: 'command', command },
      options: [
        { id: 'yes', label: 'Allow', role: 'allow' },
        { id: 'no', label: 'Deny', role: 'deny' },
      ],
    }
    this.emit({ type: 'request', request })
    return id
  }

  /** An offer that stays open when the turn is over. */
  offer(plan = 'Rewrite the parser', id = `offer-${randomUUID()}`): string {
    const request: PendingRequest = {
      id, createdAt: Date.now(), kind: 'plan', title: 'Plan', plan, standing: true,
      options: [
        { id: 'go', label: 'Implement', role: 'allow' },
        { id: 'stay', label: 'Keep planning', role: 'deny' },
      ],
    }
    this.emit({ type: 'request', request })
    return id
  }

  async send(input: OrderInput): Promise<void> {
    this.sent.push(input)
    await this.engine.onSend(this, input)
  }

  async interrupt(): Promise<void> {
    this.interrupts++
    await this.onInterrupt()
  }

  async respond(requestId: string, response: RequestResponse): Promise<void> {
    this.answers.push({ requestId, response })
    await this.onRespond(requestId)
  }

  async configure(patch: Partial<UnitConfig>): Promise<void> {
    this.configured.push(patch)
  }

  async features(): Promise<EngineFeatures> {
    return { ...FEATURES, actions: this.actions }
  }

  act(actionId: string, args: Record<string, string | boolean>) {
    return this.onAct(actionId, args)
  }

  async close(): Promise<void> {
    this.closed = true
    await this.onClose()
  }
}
