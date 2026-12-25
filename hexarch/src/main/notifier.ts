import type { Loop, RealmSnapshot, Unit } from '@shared/types'
import { excerpt } from '@shared/util'

export interface Notice {
  title: string
  body: string
  target: { unitId?: string; loopId?: string }
}

export interface NotifierDeps {
  snapshot(): RealmSnapshot
  windowFocused(): boolean
  /** Shows a native notification and returns how to take it back. */
  show(notice: Notice): () => void
  batchMs?: number
}

const BATCH_MS = 5_000

/**
 * A blocked agent is announced at once. Everything else only matters when you are elsewhere, and agents
 * tend to finish in bunches, so it is collected into a single notification.
 */
export class Notifier {
  readonly #deps: NotifierDeps
  readonly #shown = new Map<string, () => void>()
  #batch: string[] = []
  #timer: NodeJS.Timeout | undefined

  constructor(deps: NotifierDeps) {
    this.#deps = deps
  }

  loopOpened(loop: Loop): void {
    if (!this.#deps.snapshot().settings.notifications) return
    if (loop.weight === 'blocking') return this.#show([loop])
    if (this.#deps.windowFocused()) return
    this.#batch.push(loop.id)
    this.#timer ??= setTimeout(() => this.#flush(), this.#deps.batchMs ?? BATCH_MS)
  }

  /** Withdraws notifications whose loops have been dealt with. */
  update(snapshot: RealmSnapshot): void {
    if (this.#shown.size === 0) return
    const open = new Set(snapshot.loops.filter((loop) => loop.state === 'open').map((loop) => loop.id))
    for (const [loopId, withdraw] of this.#shown) {
      if (open.has(loopId)) continue
      this.#shown.delete(loopId)
      withdraw()
    }
  }

  dispose(): void {
    clearTimeout(this.#timer)
    this.#batch = []
  }

  #flush(): void {
    this.#timer = undefined
    const ids = new Set(this.#batch.splice(0))
    const snapshot = this.#deps.snapshot()
    if (this.#deps.windowFocused() || !snapshot.settings.notifications) return
    const loops = snapshot.loops.filter((loop) => ids.has(loop.id) && loop.state === 'open')
    if (loops.length > 0) this.#show(loops)
  }

  #show(loops: Loop[]): void {
    const [first] = loops
    if (!first) return
    const { units, cities } = this.#deps.snapshot()
    const who = (loop: Loop): string => {
      const unit = units.find((u) => u.id === loop.unitId)?.name
      const city = cities.find((c) => c.id === loop.cityId)?.name
      return [unit, city].filter(Boolean).join(' · ')
    }
    const target = { loopId: first.id, ...(first.unitId ? { unitId: first.unitId } : {}) }
    if (loops.length === 1) {
      const body = [first.title, excerpt(first.detail, 160)].filter(Boolean).join('\n')
      this.#shown.set(first.id, this.#deps.show({ title: who(first) || 'Hexarch', body, target }))
      return
    }
    const lines = loops.slice(0, 3).map((loop) => [who(loop), loop.title].filter(Boolean).join(': '))
    if (loops.length > 3) lines.push(`and ${loops.length - 3} more`)
    this.#deps.show({ title: `${loops.length} open loops`, body: lines.join('\n'), target })
  }
}

/** Units that would lose something if their engines were stopped now. */
export const unitsAtWork = (snapshot: RealmSnapshot): Unit[] =>
  snapshot.units.filter(({ status, escorts }) => ['starting', 'working', 'waiting'].includes(status) || escorts.some((escort) => escort.status === 'working'))

export const blockingCount = (snapshot: RealmSnapshot): number =>
  snapshot.loops.filter((loop) => loop.state === 'open' && loop.weight === 'blocking').length
