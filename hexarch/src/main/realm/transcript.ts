import type { TranscriptItem, TranscriptOp } from '@shared/types'

/** Longest transcript text kept per item; a runaway command must not fill memory and disk. */
const MAX_FIELD = 400_000

/**
 * One unit's transcript. Items are replaced, never mutated, so a list handed out stays as it was.
 */
export class Transcript {
  private items: TranscriptItem[] = []
  private index = new Map<string, number>()

  constructor(items: TranscriptItem[] = []) {
    this.replaceAll(items)
  }

  get length(): number {
    return this.items.length
  }

  get lastId(): string | undefined {
    return this.items.at(-1)?.id
  }

  all(): TranscriptItem[] {
    return this.items.slice()
  }

  from(position: number): TranscriptItem[] {
    return this.items.slice(position)
  }

  /** Everything after the item with this id, or undefined when it is not there (any more). */
  after(id: string): TranscriptItem[] | undefined {
    const at = this.index.get(id)
    return at === undefined ? undefined : this.items.slice(at + 1)
  }

  get(id: string): TranscriptItem | undefined {
    const at = this.index.get(id)
    return at === undefined ? undefined : this.items[at]
  }

  positionOf(id: string): number | undefined {
    return this.index.get(id)
  }

  findLast(test: (item: TranscriptItem) => boolean): TranscriptItem | undefined {
    return this.items.findLast(test)
  }

  /** Returns whether anything changed. Ops that make no sense (appending to an unknown item) are ignored. */
  apply(op: TranscriptOp): boolean {
    if (op.op === 'reset') {
      this.replaceAll(op.items)
      return true
    }
    if (op.op === 'upsert') {
      const at = this.index.get(op.item.id)
      if (at === undefined) {
        this.index.set(op.item.id, this.items.length)
        this.items.push({ ...op.item })
      } else {
        this.items[at] = { ...op.item }
      }
      return true
    }
    const at = this.index.get(op.itemId)
    const item = at === undefined ? undefined : this.items[at]
    if (at === undefined || !item || op.text === '') return false
    if (op.field === 'text' && 'text' in item) {
      if ((item.text ?? '').length >= MAX_FIELD) return false
      this.items[at] = { ...item, text: (item.text ?? '') + op.text } as TranscriptItem
      return true
    }
    if (op.field === 'output' && item.type === 'tool') {
      if ((item.output ?? '').length >= MAX_FIELD) return false
      this.items[at] = { ...item, output: (item.output ?? '') + op.text }
      return true
    }
    return false
  }

  /**
   * Ops that settle whatever was still moving when an engine went away: streams end and, with
   * `tools`, running tools count as failed.
   */
  settle(tools: boolean): TranscriptOp[] {
    const ops: TranscriptOp[] = []
    for (const item of this.items) {
      if ((item.type === 'assistant' || item.type === 'thinking') && item.streaming) {
        ops.push({ op: 'upsert', item: { ...item, streaming: false } })
      } else if (tools && item.type === 'tool' && item.status === 'running') {
        ops.push({ op: 'upsert', item: { ...item, status: 'failed' } })
      }
    }
    return ops
  }

  private replaceAll(items: TranscriptItem[]): void {
    this.items = []
    this.index = new Map()
    for (const item of items) this.apply({ op: 'upsert', item })
  }
}

/** Adds an op to a batch, folding it into the last one where that gives the same result. */
export function pushOp(batch: TranscriptOp[], op: TranscriptOp): void {
  const last = batch.at(-1)
  if (op.op === 'reset') {
    batch.length = 0
  } else if (last?.op === 'append' && op.op === 'append' && last.itemId === op.itemId && last.field === op.field) {
    batch[batch.length - 1] = { ...last, text: last.text + op.text }
    return
  } else if (last?.op === 'upsert' && op.op === 'upsert' && last.item.id === op.item.id) {
    batch[batch.length - 1] = op
    return
  }
  batch.push(op)
}
