import type { SDKResultMessage } from '@anthropic-ai/claude-agent-sdk'
import type { EngineEvent } from '@shared/engine'
import type { TurnOutcome } from '@shared/types'

export type TurnEnd = Extract<EngineEvent, { type: 'turn-ended' }>
export type TurnEvent = Extract<EngineEvent, { type: 'turn-started' }> | TurnEnd

type ResultSummary = Pick<SDKResultMessage, 'is_error' | 'terminal_reason' | 'queued_turn_count' | 'user_message_uuid' | 'user_message_uuids' | 'duration_ms'>

interface Turn {
  startedAt: number
  interrupted: boolean
  /** The engine reported itself as running after this turn began, so an 'idle' that follows is about this turn. */
  running: boolean
  /** A result came, but an order given during the turn has yet to be worked on. */
  held?: TurnEnd
}

/**
 * Decides where turns begin and end. It is separate from everything else because this is where races live:
 * orders cross results on the wire, Claude Code starts turns by itself when background work finishes, and a
 * result can come long after an interrupt.
 */
export class TurnTracker {
  private turn: Turn | undefined
  /** Orders sent whose turn has not finished yet, by message id. */
  private readonly pending = new Set<string>()
  /** Orders whose turn is over. A result that only names these is a late one. */
  private readonly settled = new Set<string>()

  constructor(private readonly now: () => number = Date.now) {}

  get active(): boolean {
    return this.turn !== undefined
  }

  /** Waiting for an order that crossed the last result; `idle()` settles it. */
  get holding(): boolean {
    return this.turn?.held !== undefined
  }

  sent(orderId: string): TurnEvent[] {
    this.pending.add(orderId)
    return this.begin()
  }

  /** Claude Code announces every turn, also those it starts by itself. */
  announced(): TurnEvent[] {
    const events = this.begin()
    this.turn!.running = true
    this.turn!.held = undefined
    return events
  }

  running(): void {
    if (this.turn) this.turn.running = true
  }

  interrupting(): void {
    if (this.turn) this.turn.interrupted = true
  }

  result(result: ResultSummary, error?: string): TurnEvent[] {
    const answered = result.user_message_uuids ?? (result.user_message_uuid ? [result.user_message_uuid] : [])
    const late = answered.length > 0 && answered.every((id) => this.settled.has(id))
    for (const id of answered) this.settle(id)
    const { turn } = this
    if (!turn || (late && this.pending.size > 0)) return []

    const aborted = result.terminal_reason === 'aborted_streaming' || result.terminal_reason === 'aborted_tools'
    const outcome: TurnOutcome = aborted || (turn.interrupted && result.is_error) ? 'interrupted' : error !== undefined ? 'error' : 'completed'
    const end: TurnEnd = { type: 'turn-ended', outcome, error: outcome === 'error' ? error : undefined, durationMs: result.duration_ms }

    // An order that arrived too late to be folded in still belongs to this turn, unless the user stopped it.
    // A result that names no order may be for work Claude Code began itself while an order was on its way.
    const more = this.pending.size > 0 && ((result.queued_turn_count ?? 0) > 0 || answered.length === 0)
    if (more && !turn.interrupted) {
      turn.held = end
      return []
    }
    return this.finish(end)
  }

  /** The engine says nothing is running or queued. */
  idle(): TurnEvent[] {
    const { turn } = this
    if (!turn) return []
    // Without a result of its own, this 'idle' may belong to the turn before: the realm often sends the
    // next order the moment a turn ends.
    if (!turn.held && !turn.running) return []
    const end = turn.held ?? this.endNow(turn.interrupted ? 'interrupted' : 'completed')
    this.pending.clear()
    return this.finish(end)
  }

  /** Ends the turn without waiting for the engine. `stillQueued` orders will run in a turn of their own. */
  force(outcome: TurnOutcome, error?: string, stillQueued: string[] = []): TurnEvent[] {
    for (const id of [...this.pending]) if (!stillQueued.includes(id)) this.settle(id)
    if (!this.turn) return []
    return this.finish(this.turn.interrupted ? this.endNow('interrupted') : this.endNow(outcome, error))
  }

  private begin(): TurnEvent[] {
    if (this.turn) return []
    this.turn = { startedAt: this.now(), interrupted: false, running: false }
    return [{ type: 'turn-started' }]
  }

  private finish(end: TurnEnd): TurnEvent[] {
    this.turn = undefined
    return [end]
  }

  private endNow(outcome: TurnOutcome, error?: string): TurnEnd {
    return { type: 'turn-ended', outcome, error, durationMs: this.now() - this.turn!.startedAt }
  }

  private settle(id: string): void {
    this.pending.delete(id)
    this.settled.add(id)
  }
}
