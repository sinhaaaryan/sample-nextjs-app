import type { EngineEvent, EngineSink } from '@shared/engine'

/**
 * Joins the tiny text deltas of a streaming reply, so the app handles tens of updates a second instead of
 * hundreds. Everything else passes straight through, after any text that came before it.
 */
export class Coalescer {
  private held: { itemId: string; field: 'text' | 'output'; text: string } | undefined
  private timer: NodeJS.Timeout | undefined

  constructor(private readonly sink: EngineSink, private readonly delayMs = 50, private readonly maxChars = 400) {}

  push(event: EngineEvent): void {
    if (event.type !== 'transcript' || event.op.op !== 'append') {
      this.flush()
      this.sink(event)
      return
    }
    const { itemId, field, text } = event.op
    if (this.held && (this.held.itemId !== itemId || this.held.field !== field)) this.flush()
    if (this.held) this.held.text += text
    else this.held = { itemId, field, text }
    if (this.held.text.length >= this.maxChars) this.flush()
    else this.timer ??= setTimeout(() => this.flush(), this.delayMs)
  }

  flush(): void {
    clearTimeout(this.timer)
    this.timer = undefined
    const { held } = this
    this.held = undefined
    if (held) this.sink({ type: 'transcript', op: { op: 'append', ...held } })
  }
}
