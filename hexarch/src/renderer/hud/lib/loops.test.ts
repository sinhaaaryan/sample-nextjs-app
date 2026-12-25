import type { Loop, PendingRequest } from '@shared/types'
import { describe, expect, it } from 'vitest'
import { aLoop, aRealm, aUnit } from './fixtures'
import { afterAnswer, loopHeadline, loopSubtitle, openLoops, seenLongEnough, settles, stepLoop, turnButton } from './loops'

const units = ['ada', 'kepler', 'iris', 'bohr'].map((id) => aUnit(id))
const ask = aLoop('ask', 'permission', 'ada')
const plan = aLoop('plan', 'plan', 'iris')
const report = aLoop('report', 'report', 'kepler')
const quiet = aLoop('quiet', 'stalled', 'bohr')
const chore = aLoop('chore', 'changes')
const realm = aRealm({ units })
const button = (open: Loop[], focused?: string) => turnButton(realm, open, focused)
const none = new Set<string>()

describe('the turn button', () => {
  it('names the most pressing thing when nothing is focused', () => {
    expect(button([ask, report])).toMatchObject({ mode: 'go', label: 'Ada needs approval', detail: '1 more needs you', tone: 'blocking', loopId: 'ask' })
    expect(button([report])).toMatchObject({ label: 'Read Kepler’s report', detail: 'the only one left', tone: 'attention' })
  })
  it('counts the others and skips on when a loop is focused', () => {
    expect(button([ask, plan, report, quiet], 'ask')).toMatchObject({ mode: 'go', label: '3 more need you', detail: 'skip to: Review Iris’ plan', loopId: 'plan' })
  })
  it('has the colour of the loop it leads to', () => {
    expect(button([ask, report], 'ask').tone).toBe('attention')
    expect(button([ask, quiet], 'quiet').tone).toBe('blocking')
  })
  it('marks a focused report as read', () => {
    expect(button([ask, report], 'report')).toMatchObject({ mode: 'read', label: 'Mark as read', detail: 'then 1 more needs you' })
  })
  it('stays on the last loop until it is answered', () => {
    expect(button([ask], 'ask')).toMatchObject({ mode: 'stay', label: 'Ada needs approval', detail: 'the last one' })
  })
  it('ends the turn only when nothing but chores is left', () => {
    expect(button([chore])).toMatchObject({ mode: 'end', label: 'End turn', detail: 'turn 7', tone: 'clear' })
    expect(button([chore], 'chore').mode).toBe('end')
    expect(turnButton(aRealm({ units: [aUnit('ada', { status: 'working' })] }), [], undefined).detail).toBe('1 still working')
  })
})

describe('the walk', () => {
  it('steps through in order and wraps around', () => {
    const order = [ask, plan, report]
    expect(stepLoop(order, undefined)).toBe(ask)
    expect(stepLoop(order, 'plan')).toBe(report)
    expect(stepLoop(order, 'report')).toBe(ask)
    expect(stepLoop(order, 'ask', -1)).toBe(report)
    expect(stepLoop([], 'ask')).toBeUndefined()
  })
  it('goes to the most pressing loop after an answer', () => {
    expect(afterAnswer([ask, plan, report], report, none)).toBe(ask)
  })
  it('does not bring back what was stepped past until the rest is done', () => {
    const passed = new Set(['ask'])
    expect(afterAnswer([ask, plan, report], plan, passed)).toBe(report)
    expect(afterAnswer([ask, report], report, passed)).toBe(ask)
  })
  it('ends before the chores, but goes on through them once there', () => {
    const other = aLoop('chore2', 'changes')
    expect(afterAnswer([report, chore], report, none)).toBeUndefined()
    expect(afterAnswer([chore, other], chore, none)).toBe(other)
  })
  it('leaves out snoozed and just answered loops', () => {
    expect(openLoops([ask, { ...plan, state: 'snoozed' }, report], new Set(['report']))).toEqual([ask])
  })
  it('names a city loop after its city', () => expect(loopHeadline(chore, realm)).toBe('Uncommitted work: web'))
  it('does not say the name again under the headline', () => {
    const line = (title: string) => loopSubtitle({ ...ask, title }, realm)
    expect(line('Ada wants to run npm test')).toBe('Wants to run npm test')
    expect(line('Ada asks: which one?')).toBe('Which one?')
    expect(line('Adamant refactor')).toBe('Adamant refactor')
  })
})

it('takes no answer to a card that has not been on screen for a moment', () => {
  expect(seenLongEnough(undefined, 9999)).toBe(false)
  expect(seenLongEnough(1000, 900)).toBe(false) // pressed before it was painted, handled after
  expect(seenLongEnough(1000, 1100)).toBe(false)
  expect(seenLongEnough(1000, 1350)).toBe(true)
})

describe('standing requests', () => {
  const standing = { ...plan, requestId: 'r1' }

  it('are settled by an order, unlike a request that stops the agent', () => {
    const order = { type: 'unit.order', unitId: 'iris', text: 'x', via: 'text' } as const
    expect(settles(order, standing, true)).toBe(true)
    expect(settles(order, standing)).toBe(false)
  })
})

it('knows which commands from elsewhere deal with a loop', () => {
  expect(settles({ type: 'unit.order', unitId: 'kepler', text: 'x', via: 'text' }, report)).toBe(true)
  expect(settles({ type: 'unit.order', unitId: 'ada', text: 'x', via: 'text' }, report)).toBe(false)
  expect(settles({ type: 'unit.interrupt', unitId: 'bohr' }, quiet)).toBe(true)
  expect(settles({ type: 'loop.close', loopId: 'report' }, report)).toBe(true)
  expect(settles({ type: 'unit.rename', unitId: 'kepler', name: 'x' }, report)).toBe(false)
})
