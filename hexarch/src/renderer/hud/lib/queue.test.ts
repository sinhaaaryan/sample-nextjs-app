import type { PendingRequest, TranscriptItem, Unit } from '@shared/types'
import { describe, expect, it } from 'vitest'
import { aLoop, aUnit } from './fixtures'
import { holdOf } from './queue'

const ada = (over: Partial<Unit> = {}) => aUnit('ada', { queue: [{ id: 'q', text: 'then deploy', createdAt: 0 }], ...over })
const why = (...args: Parameters<typeof holdOf>) => holdOf(...args)?.why

describe('queued orders', () => {
  it('need no word while the unit is at work, or when there are none', () => {
    expect(holdOf(ada({ status: 'working' }), [])).toBeUndefined()
    expect(holdOf(ada({ status: 'waiting', requests: [{ id: 'p', kind: 'permission' } as PendingRequest] }), [])).toBeUndefined()
    expect(holdOf(aUnit('ada'), [aLoop('e', 'error', 'ada')])).toBeUndefined()
  })
  it('say what holds them', () => {
    expect(why(ada(), [aLoop('e', 'error', 'ada')])).toMatch(/error/)
    expect(why(ada(), [aLoop('r', 'reply', 'ada')])).toMatch(/asked you/)
    expect(why(ada(), [aLoop('u', 'unfinished', 'ada', { state: 'snoozed' })])).toMatch(/stopped early/)
    expect(why(ada(), [], [{ id: 't', at: 0, type: 'turn-end', outcome: 'interrupted' } as TranscriptItem])).toMatch(/interrupted/)
    expect(why(ada(), [aLoop('e', 'error', 'bohr')])).toMatch(/until you send/)
  })
  it('can be sent on, unless something has to happen first', () => {
    expect(holdOf(ada(), [])?.free).toBe(true)
    expect(holdOf(ada({ inTerminal: true, status: 'dormant' }), [])).toMatchObject({ free: false })
    expect(holdOf(ada({ status: 'waiting', requests: [{ id: 'p', kind: 'plan', standing: true } as PendingRequest] }), [])).toMatchObject({ free: false, requestId: 'p' })
  })
})
