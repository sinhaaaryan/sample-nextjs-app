import type { TranscriptItem, TranscriptOp } from '@shared/types'

export interface Transcript {
  items: TranscriptItem[]
  index: Map<string, number>
}

export function fromItems(items: TranscriptItem[]): Transcript {
  return { items, index: new Map(items.map((item, i) => [item.id, i])) }
}

/** Untouched items keep their identity, so memoised rows do not render again. */
export function applyOps(transcript: Transcript, ops: readonly TranscriptOp[]): Transcript {
  let items = transcript.items.slice()
  let index = transcript.index
  let owned = false
  for (const op of ops) {
    if (op.op === 'reset') {
      items = op.items.slice()
      index = new Map(items.map((item, i) => [item.id, i]))
      owned = true
    } else if (op.op === 'upsert') {
      const at = index.get(op.item.id)
      if (at === undefined) {
        if (!owned) index = new Map(index)
        owned = true
        index.set(op.item.id, items.length)
        items.push(op.item)
      } else {
        items[at] = op.item
      }
    } else {
      const at = index.get(op.itemId)
      const item = at === undefined ? undefined : items[at]
      if (at === undefined || !item) continue
      if (op.field === 'output' && item.type === 'tool') items[at] = { ...item, output: (item.output ?? '') + op.text }
      else if (op.field === 'text' && 'text' in item) items[at] = { ...item, text: (item.text ?? '') + op.text }
    }
  }
  return { items, index }
}

export type Row =
  | { kind: 'item'; key: string; item: TranscriptItem }
  /** Everything one subagent did, gathered where it first appears. */
  | { kind: 'escort'; key: string; escortId: string; items: TranscriptItem[] }

/**
 * Subagents run interleaved with their unit and with each other. Reading them in arrival order is
 * hopeless, so each becomes one foldable row.
 */
export function toRows(items: readonly TranscriptItem[], previous: readonly Row[] = []): Row[] {
  const rows: Row[] = []
  const escorts = new Map<string, Extract<Row, { kind: 'escort' }>>()
  for (const item of items) {
    if (!item.escortId) {
      const old = previous[rows.length]
      rows.push(old?.kind === 'item' && old.item === item ? old : { kind: 'item', key: item.id, item })
      continue
    }
    const group = escorts.get(item.escortId)
    if (group) {
      group.items.push(item)
      continue
    }
    const row = { kind: 'escort' as const, key: `escort:${item.escortId}`, escortId: item.escortId, items: [item] }
    escorts.set(item.escortId, row)
    rows.push(row)
  }
  return rows
}

/** The unit's own closing words: what a report or a prose question is about. */
export function lastWords(items: readonly TranscriptItem[]): string | undefined {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!
    if (item.escortId) continue
    if (item.type === 'user') return undefined
    if (item.type === 'assistant' && item.text.trim()) return item.text
  }
  return undefined
}

/** The tail of the unit's own work, for loops about what it was doing when it stopped. */
export function lastTool(items: readonly TranscriptItem[]): Extract<TranscriptItem, { type: 'tool' }> | undefined {
  return items.findLast((i): i is Extract<TranscriptItem, { type: 'tool' }> => i.type === 'tool' && !i.escortId)
}
