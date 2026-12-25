import { describe, expect, it } from 'vitest'
import type { Loop, LoopKind, Todo } from '@shared/types'
import { classifyEnding, isStalled, LoopBook, openTodos, type LoopDraft } from './loops'

function book() {
  const log: string[] = []
  const clock = { now: 1000, turn: 1 }
  const loops = new LoopBook({
    now: () => clock.now,
    turn: () => clock.turn,
    opened: (loop) => log.push(`opened ${loop.key}`),
    woke: (loop) => log.push(`woke ${loop.key}`),
    closed: (loop) => log.push(`closed ${loop.key} ${loop.resolution?.how}`),
  })
  const open = (kind: LoopKind, key: string = kind, extra: Partial<LoopDraft> = {}, news = false): Loop => {
    clock.now++
    return loops.open({ key, kind, cityId: 'c', unitId: 'u', title: key, detail: '', ...extra }, { news })
  }
  return { loops, log, clock, open, keys: () => loops.list().map((loop) => loop.key) }
}

describe('LoopBook', () => {
  it('lists by weight, errors first among attention, then oldest first, sleeping ones last', () => {
    const { loops, open, keys } = book()
    open('changes')
    open('report')
    open('stalled')
    open('error')
    open('reply')
    open('question')
    open('permission')
    expect(keys()).toEqual(['question', 'permission', 'error', 'report', 'stalled', 'reply', 'changes'])
    loops.snooze(loops.byKey('question')!.id, { untilTurn: 3 })
    expect(keys().at(-1)).toBe('question')
    expect(loops.blockers().map((loop) => loop.key)).toEqual(['permission', 'error', 'report', 'stalled', 'reply'])
  })

  it('keeps one loop per key and updates its words', () => {
    const { loops, log, open } = book()
    const first = open('report', 'report', { title: 'one' })
    const second = open('report', 'report', { title: 'two' })
    expect(second).toMatchObject({ id: first.id, openedAt: first.openedAt, title: 'two' })
    expect(loops.list()).toHaveLength(1)
    expect(log).toEqual(['opened report'])
  })

  it('wakes by the clock and by the turn, once', () => {
    const { loops, log, clock, open } = book()
    loops.snooze(open('report', 'a').id, { until: 5000 })
    loops.snooze(open('report', 'b').id, { untilTurn: 3 })
    expect(loops.wakeDue()).toEqual([])
    clock.now = 5000
    expect(loops.wakeDue().map((loop) => loop.key)).toEqual(['a'])
    clock.turn = 3
    expect(loops.wakeDue().map((loop) => loop.key)).toEqual(['b'])
    expect(loops.wakeDue()).toEqual([])
    expect(loops.list().every((loop) => loop.state === 'open' && !('snooze' in loop))).toBe(true)
    expect(log).toEqual(['opened a', 'opened b', 'woke a', 'woke b'])
  })

  it('wakes a sleeping loop for news, not for a rewording', () => {
    const { loops, open } = book()
    loops.snooze(open('report').id, { untilTurn: 9 })
    expect(open('report').state).toBe('snoozed')
    expect(open('report', 'report', {}, true).state).toBe('open')
  })

  it('closes sleeping loops too, with the reason', () => {
    const { loops, log, open } = book()
    loops.snooze(open('permission').id, { untilTurn: 9 })
    const [closed] = loops.close((loop) => loop.unitId === 'u', { how: 'resolved', by: 'agent' })
    expect(closed).toMatchObject({ state: 'closed', resolution: { how: 'resolved', by: 'agent' } })
    expect(closed).not.toHaveProperty('snooze')
    expect(loops.list()).toEqual([])
    expect(log.at(-1)).toBe('closed permission resolved')
  })
})

describe('classifyEnding', () => {
  const todos: Todo[] = [{ id: '1', text: 'a', status: 'done' }, { id: '2', text: 'b', status: 'pending' }]
  const base = { outcome: 'completed', byUser: false, todos: [] } as const

  it.each([
    ['a failure', { ...base, outcome: 'error', todos, ask: 'x?' }, 'error'],
    ['open todos', { ...base, todos, ask: 'x?' }, 'unfinished'],
    ['a question', { ...base, ask: 'x?' }, 'reply'],
    ['nothing special', base, 'report'],
    ['an interruption by someone else', { ...base, outcome: 'interrupted' }, 'unfinished'],
    ['an interruption by the user', { ...base, outcome: 'interrupted', byUser: true, todos }, undefined],
    ['an abort reported as an error', { ...base, outcome: 'error', byUser: true }, undefined],
    ['completion in the moment the user interrupts', { ...base, byUser: true }, 'report'],
    ['todos the user already let go', { ...base, todos, acceptedTodos: openTodos(todos) }, 'report'],
  ] as const)('%s', (_, ending, kind) => {
    expect(classifyEnding(ending)).toBe(kind)
  })
})

it('counts silence', () => {
  expect(isStalled(0, 10 * 60_000 - 1, 10)).toBe(false)
  expect(isStalled(0, 10 * 60_000, 10)).toBe(true)
})
