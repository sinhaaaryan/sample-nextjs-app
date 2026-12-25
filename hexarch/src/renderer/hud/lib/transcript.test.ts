import type { TranscriptItem } from '@shared/types'
import { describe, expect, it } from 'vitest'
import { applyOps, fromItems, lastWords, toRows } from './transcript'

const said = (id: string, text: string, over = {}): TranscriptItem => ({ id, at: 0, type: 'assistant', text, ...over })
const user = (id: string, text: string) => ({ id, at: 0, type: 'user', text }) as TranscriptItem

describe('the transcript', () => {
  it('appends, replaces and streams, keeping untouched items as they were', () => {
    const start = fromItems([user('u', 'go'), said('a', 'Hel')])
    const next = applyOps(start, [
      { op: 'append', itemId: 'a', field: 'text', text: 'lo' },
      { op: 'upsert', item: said('b', 'more') },
      { op: 'append', itemId: 'gone', field: 'text', text: '?' },
    ])
    expect(next.items.map((i) => ('text' in i ? i.text : ''))).toEqual(['go', 'Hello', 'more'])
    expect(next.items[0]).toBe(start.items[0])
    expect(start.items).toHaveLength(2)
    expect(start.index.has('b')).toBe(false)
    expect(applyOps(next, [{ op: 'reset', items: [said('z', 'new')] }]).index).toEqual(new Map([['z', 0]]))
  })
  it('gathers each subagent in one row and reuses unchanged rows', () => {
    const items = [said('a', '1'), said('e1', 'x', { escortId: 'E' }), said('b', '2'), said('e2', 'y', { escortId: 'E' })]
    const rows = toRows(items)
    expect(rows.map((r) => (r.kind === 'escort' ? r.items.length : r.key))).toEqual(['a', 2, 'b'])
    const again = toRows([...items, said('c', '3')], rows)
    expect(again[0]).toBe(rows[0])
    expect(again).toHaveLength(4)
  })
  it('takes the closing words from the unit itself, after the last order', () => {
    expect(lastWords([said('a', 'Done.'), said('e', 'sub', { escortId: 'E' })])).toBe('Done.')
    expect(lastWords([said('a', 'Old.'), user('u', 'again')])).toBeUndefined()
  })
})
