import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Escort, Loop, RealmSnapshot, UnitStatus } from '@shared/types'
import { blockingCount, Notifier, unitsAtWork, type Notice } from './notifier'

let loops: Loop[]
let focused: boolean
let enabled: boolean
let shown: Notice[]
const withdrawn = vi.fn()

const snapshot = () => ({
  loops, units: [{ id: 'u', name: 'Ada' }], cities: [{ id: 'c', name: 'Lantern' }], settings: { notifications: enabled },
}) as unknown as RealmSnapshot

function open(id: string, weight: Loop['weight']): Loop {
  const loop: Loop = { id, key: id, kind: 'report', weight, cityId: 'c', unitId: 'u', title: `Title ${id}`, detail: 'Detail', openedAt: 0, openedTurn: 1, state: 'open' }
  loops.push(loop)
  notifier.loopOpened(loop)
  return loop
}

let notifier: Notifier
beforeEach(() => {
  vi.useFakeTimers()
  loops = []; focused = false; enabled = true; shown = []
  withdrawn.mockClear()
  notifier = new Notifier({ snapshot, windowFocused: () => focused, show: (n) => { shown.push(n); return withdrawn } })
})
afterEach(() => vi.useRealTimers())

it('announces blocking loops at once, even when focused, and withdraws them when they close', () => {
  focused = true
  const loop = open('a', 'blocking')
  expect(shown).toEqual([{ title: 'Ada · Lantern', body: 'Title a\nDetail', target: { unitId: 'u', loopId: 'a' } }])
  expect(blockingCount(snapshot())).toBe(1)
  notifier.update(snapshot())
  expect(withdrawn).not.toHaveBeenCalled()
  loop.state = 'closed'
  notifier.update(snapshot())
  expect(withdrawn).toHaveBeenCalledOnce()
})

it('batches the others and leaves out those already closed', () => {
  for (const id of ['a', 'b', 'c', 'd', 'e']) open(id, 'attention')
  loops[1]!.state = 'closed'
  expect(shown).toEqual([])
  vi.runAllTimers()
  expect(shown).toHaveLength(1)
  expect(shown[0]!.title).toBe('4 open loops')
  expect(shown[0]!.body).toContain('and 1 more')
})

it('stays quiet about the others when focused, and about everything when turned off', () => {
  focused = true
  open('a', 'attention')
  enabled = false
  open('b', 'blocking')
  vi.runAllTimers()
  expect(shown).toEqual([])
})

it('counts a unit as at work while a helper of it is', () => {
  const unit = (name: string, status: UnitStatus, ...escorts: Escort['status'][]) => ({ name, status, escorts: escorts.map((s) => ({ status: s })) })
  const units = [unit('a', 'idle', 'done'), unit('b', 'idle', 'done', 'working'), unit('c', 'waiting'), unit('d', 'dormant')]
  expect(unitsAtWork({ units } as unknown as RealmSnapshot).map(({ name }) => name)).toEqual(['b', 'c'])
})
