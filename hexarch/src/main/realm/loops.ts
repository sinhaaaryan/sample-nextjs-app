import { randomUUID } from 'node:crypto'
import type { Loop, LoopKind, LoopSnooze, LoopWeight, Todo, TurnOutcome } from '@shared/types'

export type Resolution = NonNullable<Loop['resolution']>
export type LoopDraft = Pick<Loop, 'key' | 'kind' | 'cityId' | 'title' | 'detail'> & Partial<Pick<Loop, 'unitId' | 'requestId' | 'weight'>>

const WEIGHTS: Record<LoopKind, LoopWeight> = {
  permission: 'blocking',
  question: 'blocking',
  plan: 'blocking',
  form: 'blocking',
  error: 'attention',
  reply: 'attention',
  unfinished: 'attention',
  report: 'attention',
  stalled: 'attention',
  changes: 'housekeeping',
}

/** What new orders to a unit settle. Requests need an answer, and changes need a commit. */
export const SETTLED_BY_ORDERS: readonly LoopKind[] = ['error', 'unfinished', 'reply', 'report', 'stalled']

/** What keeps a unit's queue back until the user has said something about it. */
export const HOLDS_QUEUE: readonly LoopKind[] = ['error', 'unfinished', 'reply']

export const weightOf = (kind: LoopKind): LoopWeight => WEIGHTS[kind]

export const loopKey = {
  request: (unitId: string, requestId: string): string => `request:${unitId}:${requestId}`,
  /** One of each kind per unit: a newer report replaces the older one, but never an unanswered question. */
  unit: (kind: LoopKind, unitId: string): string => `${kind}:${unitId}`,
  changes: (dir: string): string => `changes:${dir}`,
}

const RANK: Record<LoopWeight, number> = { blocking: 0, attention: 1, housekeeping: 2 }

/** Most pressing first; sleeping loops come after everything that is awake. */
export function compareLoops(a: Loop, b: Loop): number {
  return (
    Number(a.state === 'snoozed') - Number(b.state === 'snoozed') ||
    RANK[a.weight] - RANK[b.weight] ||
    Number(b.kind === 'error') - Number(a.kind === 'error') ||
    a.openedAt - b.openedAt
  )
}

export interface LoopHooks {
  now(): number
  turn(): number
  /** A loop that was not there before. */
  opened(loop: Loop): void
  /** A sleeping loop that came back by itself. */
  woke(loop: Loop): void
  closed(loop: Loop): void
}

/** The loops that are open or asleep. Closed ones are handed to `closed` and forgotten. */
export class LoopBook {
  private readonly live = new Map<string, Loop>()

  constructor(
    private readonly hooks: LoopHooks,
    loops: readonly Loop[] = [],
  ) {
    for (const loop of loops) if (loop.state !== 'closed') this.live.set(loop.key, { ...loop, weight: weightOf(loop.kind) })
  }

  list(): Loop[] {
    return [...this.live.values()].sort(compareLoops)
  }

  get(id: string): Loop | undefined {
    return this.find((loop) => loop.id === id)
  }

  byKey(key: string): Loop | undefined {
    return this.live.get(key)
  }

  find(test: (loop: Loop) => boolean): Loop | undefined {
    for (const loop of this.live.values()) if (test(loop)) return loop
    return undefined
  }

  ofUnit(unitId: string): Loop[] {
    return this.list().filter((loop) => loop.unitId === unitId)
  }

  /** Awake loops that keep a turn from ending. */
  blockers(): Loop[] {
    return this.list().filter((loop) => loop.state === 'open' && loop.weight !== 'housekeeping')
  }

  /**
   * Opens a loop, or brings the one with the same key up to date. With `news` a sleeping loop wakes up,
   * because what the user put off is no longer what there is to see.
   */
  open(draft: LoopDraft, options: { news?: boolean } = {}): Loop {
    const known = this.live.get(draft.key)
    if (known) {
      const next: Loop = { ...known, ...draft }
      this.live.set(draft.key, next)
      if (options.news && next.state === 'snoozed') return this.rouse(next)
      return next
    }
    const loop: Loop = {
      weight: weightOf(draft.kind),
      ...draft,
      id: randomUUID(),
      openedAt: this.hooks.now(),
      openedTurn: this.hooks.turn(),
      state: 'open',
    }
    this.live.set(loop.key, loop)
    this.hooks.opened(loop)
    return loop
  }

  close(test: (loop: Loop) => boolean, resolution: Resolution): Loop[] {
    const closed: Loop[] = []
    for (const loop of [...this.live.values()]) {
      if (!test(loop)) continue
      this.live.delete(loop.key)
      const { snooze: _, ...rest } = loop
      const done: Loop = { ...rest, state: 'closed', closedAt: this.hooks.now(), resolution }
      closed.push(done)
      this.hooks.closed(done)
    }
    return closed
  }

  closeKey(key: string, resolution: Resolution): Loop | undefined {
    return this.live.has(key) ? this.close((loop) => loop.key === key, resolution)[0] : undefined
  }

  snooze(id: string, snooze: LoopSnooze): void {
    const loop = this.get(id)
    if (loop) this.live.set(loop.key, { ...loop, state: 'snoozed', snooze })
  }

  /** By the user. */
  wake(id: string): void {
    const loop = this.get(id)
    if (loop?.state !== 'snoozed') return
    const { snooze: _, ...rest } = loop
    this.live.set(loop.key, { ...rest, state: 'open' })
  }

  /** Wakes what is due by the clock or by the turn number. */
  wakeDue(): Loop[] {
    const due = [...this.live.values()].filter(
      ({ state, snooze }) =>
        state === 'snoozed' &&
        (!snooze || ('until' in snooze ? snooze.until <= this.hooks.now() : snooze.untilTurn <= this.hooks.turn())),
    )
    return due.sort(compareLoops).map((loop) => this.rouse(loop))
  }

  /** Changes the wording without waking anything. */
  reword(id: string, title: string, detail: string): void {
    const loop = this.get(id)
    if (loop) this.live.set(loop.key, { ...loop, title, detail })
  }

  private rouse(loop: Loop): Loop {
    const { snooze: _, ...rest } = loop
    const awake: Loop = { ...rest, state: 'open' }
    this.live.set(loop.key, awake)
    this.hooks.woke(awake)
    return awake
  }
}

export type EndingKind = 'error' | 'unfinished' | 'reply' | 'report'

export interface Ending {
  outcome: TurnOutcome
  /** The user stopped the unit. */
  byUser: boolean
  todos: readonly Todo[]
  /** Signature of open todos the user has already waved through; see `openTodos`. */
  acceptedTodos?: string
  /** What the closing message asks, from findAsk(). */
  ask?: string
}

/** Identifies a set of open todos, so that leaving them open can be accepted once and for all. */
export const openTodos = (todos: readonly Todo[]): string =>
  todos.filter((todo) => todo.status !== 'done').map((todo) => todo.text).join('\n')

/** What a finished turn leaves open. Undefined when the user ended it. */
export function classifyEnding(ending: Ending): EndingKind | undefined {
  if (ending.byUser && ending.outcome !== 'completed') return undefined
  if (ending.outcome === 'error') return 'error'
  // Nobody here interrupted it, so work was cut off without the user knowing.
  if (ending.outcome === 'interrupted') return 'unfinished'
  const open = openTodos(ending.todos)
  if (open !== '' && open !== ending.acceptedTodos) return 'unfinished'
  return ending.ask === undefined ? 'report' : 'reply'
}

/** Which older loops of the unit a newer ending makes obsolete. An unanswered question outlives a report. */
export function supersededBy(kind: EndingKind): LoopKind[] {
  const older: LoopKind[] = ['error', 'unfinished', 'report', 'stalled']
  return older.filter((other) => other !== kind)
}

export const isStalled = (lastSign: number, now: number, stallMinutes: number): boolean =>
  now - lastSign >= stallMinutes * 60_000
