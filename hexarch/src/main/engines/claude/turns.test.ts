import { describe, expect, it } from 'vitest'
import { TurnTracker } from './turns'

const result = (ids: string[] | undefined, extra: object = {}) => ({ is_error: false, duration_ms: 1, user_message_uuids: ids, ...extra }) as Parameters<TurnTracker['result']>[0]
const aborted = { is_error: true, terminal_reason: 'aborted_streaming' }
const types = (events: { type: string }[]) => events.map((event) => event.type)

describe('turn tracker', () => {
  it('gives a steer that crossed the result a turn of its own', () => {
    const turns = new TurnTracker()
    turns.sent('a')
    turns.announced()
    expect(turns.sent('b')).toEqual([])
    expect(types(turns.result(result(['a'], { queued_turn_count: 0 })))).toEqual(['turn-ended'])
    expect(types(turns.announced())).toEqual(['turn-started'])
    expect(types(turns.result(result(['b'])))).toEqual(['turn-ended'])
    expect(turns.idle()).toEqual([])
  })

  it('keeps the turn open for an order the engine has queued', () => {
    const turns = new TurnTracker()
    turns.sent('a')
    turns.sent('b')
    expect(turns.result(result(['a'], { queued_turn_count: 1 }))).toEqual([])
    expect(turns.holding).toBe(true)
    expect(turns.announced()).toEqual([])
    expect(types(turns.result(result(['b'])))).toEqual(['turn-ended'])
  })

  it('stops holding when the engine goes idle instead', () => {
    const turns = new TurnTracker()
    turns.sent('a')
    turns.sent('b')
    turns.result(result(['a'], { queued_turn_count: 1 }))
    expect(turns.idle()).toMatchObject([{ type: 'turn-ended', outcome: 'completed' }])
  })

  it('ignores the result of a turn that was already declared over', () => {
    const turns = new TurnTracker()
    turns.sent('a')
    turns.interrupting()
    expect(turns.force('interrupted')).toMatchObject([{ outcome: 'interrupted' }])
    turns.sent('b')
    expect(turns.result(result(['a'], aborted))).toEqual([])
    expect(turns.result(result(['b']))).toMatchObject([{ outcome: 'completed' }])
  })

  it("ignores the previous turn's idle after a quick next order", () => {
    const turns = new TurnTracker()
    turns.sent('a')
    turns.announced()
    turns.result(result(['a']))
    turns.sent('b')
    expect(turns.idle()).toEqual([])
    turns.running()
    turns.announced()
    expect(types(turns.result(result(['b'])))).toEqual(['turn-ended'])
  })

  it('ends a turn that never produces a result', () => {
    const turns = new TurnTracker()
    turns.sent('a')
    turns.running()
    expect(turns.idle()).toMatchObject([{ outcome: 'completed' }])
  })

  it('tells interrupted, failed and completed apart', () => {
    const run = (fields: object, error?: string, interrupt = false) => {
      const turns = new TurnTracker()
      turns.sent('a')
      if (interrupt) turns.interrupting()
      return turns.result(result(['a'], fields), error)[0]
    }
    expect(run({})).toMatchObject({ outcome: 'completed' })
    expect(run(aborted, 'x', true)).toMatchObject({ outcome: 'interrupted', error: undefined })
    expect(run({ is_error: true }, 'x')).toMatchObject({ outcome: 'error', error: 'x' })
    // It finished before the interrupt reached it.
    expect(run({}, undefined, true)).toMatchObject({ outcome: 'completed' })
  })
})
