import type {
  ActionResult, ContextGauge, EngineFeatures, EngineId, EngineStatus, Escort, ImageInput, PastSession,
  PendingRequest, RequestResponse, Stance, Todo, TranscriptItem, TranscriptOp, TurnOutcome, UnitConfig, Usage,
} from './types'

/** What a coding agent has to provide to drive a unit. Adding an engine means implementing this. */
export interface EngineAdapter {
  readonly id: EngineId
  readonly name: string

  /** Finds the binary, its version and sign-in state. Must not throw and must not spend tokens. */
  probe(): Promise<EngineStatus>

  /** Starts or resumes a session. Resolves once it accepts input; events may arrive before that. */
  open(options: OpenOptions, sink: EngineSink): Promise<EngineSession>

  /** Features before any session exists, for the "new unit" dialog. May return cached or partial data. */
  features(cwd: string): Promise<EngineFeatures>

  /** Sessions this engine has on disk for a directory, including ones started outside this app. */
  listSessions(cwd: string): Promise<PastSession[]>

  /** A past session's transcript, oldest first. User items use `via: 'history'`. */
  readSession(sessionId: string, cwd: string): Promise<TranscriptItem[]>

  /** The engine's own terminal UI on this session, for anything the app has no control for. */
  terminalCommand(options: { sessionId?: string; cwd: string }): Promise<{ file: string; args: string[]; env: Record<string, string> }>

  dispose(): Promise<void>
}

export interface OpenOptions {
  unitId: string
  cwd: string
  config: UnitConfig
  /** Session to resume. */
  resume?: string
  title?: string
}

export interface OrderInput {
  /**
   * A UUID. Also the id of the realm's `user` transcript item, so 'checkpoint' action arguments refer to it.
   */
  id: string
  text: string
  images?: ImageInput[]
}

export interface EngineSession {
  /** Undefined until the engine has assigned one; also announced through a 'session' event. */
  readonly sessionId: string | undefined

  /**
   * Sends an order. While a turn is running, 'steer' folds it into that turn; the realm holds
   * 'queue' orders itself and only sends them when the unit is idle.
   */
  send(input: OrderInput): Promise<void>

  /** Stops the running turn. The session stays usable. Resolves when the engine has acknowledged. */
  interrupt(): Promise<void>

  respond(requestId: string, response: RequestResponse): Promise<void>

  /** Applies from the next turn at the latest. */
  configure(patch: Partial<UnitConfig>): Promise<void>

  features(): Promise<EngineFeatures>

  /** Runs one of `features().actions`. Throws an Error with a user-readable message on failure. */
  act(actionId: string, args: Record<string, string | boolean>): Promise<ActionResult>

  close(): Promise<void>
}

export type EngineSink = (event: EngineEvent) => void

/**
 * Rules adapters follow:
 * - Do not emit `user` items for orders passed to send(); the realm records those.
 * - Every turn that starts ends with exactly one 'turn-ended', also after interrupt, error or crash.
 * - Every request is followed by 'request-resolved' once it is answered, cancelled or superseded.
 *   Requests end with their turn unless they are `standing`; announce a standing one before 'turn-ended'.
 * - Item ids are stable: a tool's running and finished states are upserts of the same id.
 * - Do not emit live 'turn-end' items; the realm writes them from 'turn-ended' and the turn's usage.
 * - send() counts as accepted when it resolves or 'turn-started' arrives, whichever is first. A steer that
 *   loses the race with the end of the turn either rejects or starts a new turn with 'turn-started'.
 * - A 'reset' covers this session's own history; the realm keeps what earlier engines wrote.
 */
export type EngineEvent =
  | { type: 'session'; sessionId: string; model?: string }
  | { type: 'transcript'; op: TranscriptOp }
  | { type: 'activity'; text: string }
  | { type: 'request'; request: PendingRequest }
  | { type: 'request-resolved'; requestId: string }
  | { type: 'todos'; todos: Todo[] }
  | { type: 'escort'; escort: Escort }
  /** Usage is the change since the previous event, not a running total. */
  | { type: 'usage'; delta: Usage }
  | { type: 'context'; context: ContextGauge }
  | { type: 'config'; patch: { model?: string; effort?: string; stance?: Stance } }
  | { type: 'suggestion'; text: string }
  | { type: 'features-changed' }
  | { type: 'turn-started' }
  | { type: 'turn-ended'; outcome: TurnOutcome; error?: string; durationMs?: number }
  /** The engine process is gone. A turn in progress must have been ended first. */
  | { type: 'closed'; error?: string }
