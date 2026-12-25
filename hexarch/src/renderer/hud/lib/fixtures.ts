import type { City, Loop, LoopKind, RealmSnapshot, Unit } from '@shared/types'

/** Small realm pieces for the tests beside this file. */
export const aUnit = (id: string, over: Partial<Unit> = {}): Unit => ({
  id, name: id.charAt(0).toUpperCase() + id.slice(1), engine: 'claude', cityId: 'web', hex: { q: 0, r: 0 }, status: 'idle', activity: '', objective: '',
  config: { stance: 'ask' }, tenures: [], cwd: '/web', usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0 }, todos: [], escorts: [], queue: [], requests: [],
  createdAt: 0, lastActivityAt: 0, ...over,
})

export const aCity = (id: string, over: Partial<City> = {}): City => ({ id, name: id, path: `/${id}`, hex: { q: 0, r: 0 }, color: 0, backlog: [], foundedAt: 0, ...over })

const BLOCKING: readonly LoopKind[] = ['permission', 'question', 'plan', 'form']

export const aLoop = (id: string, kind: LoopKind, unitId?: string, over: Partial<Loop> = {}): Loop => ({
  id, key: id, kind, weight: BLOCKING.includes(kind) ? 'blocking' : kind === 'changes' ? 'housekeeping' : 'attention',
  cityId: 'web', unitId, title: id, detail: '', openedAt: 0, openedTurn: 1, state: 'open', ...over,
})

export const aRealm = (over: Partial<RealmSnapshot> = {}): RealmSnapshot => ({
  seed: 1, turn: { number: 7 } as RealmSnapshot['turn'], cities: [aCity('web')], units: [], loops: [], engines: [], settings: {} as RealmSnapshot['settings'],
  totals: { tokens: 0, costUsd: 0, loopsClosed: 0, ordersGiven: 0 }, demo: false, ...over,
})
