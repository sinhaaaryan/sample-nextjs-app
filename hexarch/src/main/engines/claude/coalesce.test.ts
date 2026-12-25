import { expect, it, vi } from 'vitest'
import type { EngineEvent } from '@shared/engine'
import { Coalescer } from './coalesce'

it('joins small deltas, in order with everything else', () => {
  vi.useFakeTimers()
  const seen: EngineEvent[] = []
  const out = new Coalescer((event) => seen.push(event), 50, 10)
  const append = (itemId: string, text: string) => out.push({ type: 'transcript', op: { op: 'append', itemId, field: 'text', text } })
  const texts = () => seen.map((event) => (event.type === 'transcript' && event.op.op === 'append' ? event.op.text : event.type))
  append('a', 'x')
  append('a', 'y')
  expect(seen).toEqual([])
  vi.advanceTimersByTime(50)
  append('a', 'z')
  append('b', '1')
  out.push({ type: 'activity', text: 'q' })
  append('b', '1234567890')
  expect(texts()).toEqual(['xy', 'z', '1', 'activity', '1234567890'])
  vi.useRealTimers()
})
