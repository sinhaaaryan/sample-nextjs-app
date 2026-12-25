import type { EngineEvent, EngineSink } from '@shared/engine'

const DELAY_MS = 40
const MAX_CHARS = 1_000

type Append = Extract<Extract<EngineEvent, { type: 'transcript' }>['op'], { op: 'append' }>

/** Joins small text deltas for the same item. The order of all events is kept. */
export class Coalescer {
  private readonly sink: EngineSink
  private pending: Append | undefined
  private timer: NodeJS.Timeout | undefined

  constructor(sink: EngineSink) {
    this.sink = sink
  }

  emit(event: EngineEvent): void {
    const op = event.type === 'transcript' && event.op.op === 'append' ? event.op : undefined
    if (op && this.pending?.itemId === op.itemId && this.pending.field === op.field) {
      this.pending.text += op.text
    } else {
      this.flush()
      if (!op) return this.sink(event)
      this.pending = { ...op }
      this.timer = setTimeout(() => this.flush(), DELAY_MS)
    }
    if (this.pending.text.length >= MAX_CHARS) this.flush()
  }

  flush(): void {
    clearTimeout(this.timer)
    const op = this.pending
    this.pending = undefined
    if (op) this.sink({ type: 'transcript', op })
  }
}
