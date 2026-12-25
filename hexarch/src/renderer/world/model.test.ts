import type { City, Loop, RealmSnapshot, Unit } from '@shared/types'
import { describe, expect, it } from 'vitest'
import { citySize, toWorldModel } from './model'
import { territory } from './territory'
import { standingPlaces } from './standing'

const city = (id: string, more: Partial<City> = {}): City => ({
  id, name: id, path: `/${id}`, hex: { q: 0, r: 0 }, color: 3, backlog: [], foundedAt: 0, ...more,
})

const unit = (id: string, more: Partial<Unit> = {}): Unit => ({
  id, name: id, engine: 'claude', cityId: 'c', hex: { q: 1, r: 0 }, status: 'idle', activity: '', objective: '', config: { stance: 'ask' },
  tenures: [], cwd: '/', usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0 }, todos: [], escorts: [], queue: [], requests: [],
  createdAt: 0, lastActivityAt: 0, ...more,
})

const loop = (id: string, more: Partial<Loop> = {}): Loop => ({
  id, key: id, kind: 'report', weight: 'attention', cityId: 'c', title: '', detail: '', openedAt: 0, openedTurn: 1, state: 'open', ...more,
})

const snapshot = (more: Partial<RealmSnapshot>): RealmSnapshot => ({
  seed: 9, cities: [], units: [], loops: [], engines: [], demo: false,
  turn: { number: 1, startedAt: 0, loopsOpened: 0, loopsClosed: 0, ordersGiven: 0, tokens: 0, costUsd: 0, carriedOver: 0 },
  totals: { tokens: 0, costUsd: 0, loopsClosed: 0, ordersGiven: 0 },
  settings: { defaultEngine: 'claude', defaultStance: 'ask', stallMinutes: 5, notifications: true, voice: { speakLoops: false, rate: 1, model: '', readBackMs: 0 } },
  ...more,
})

describe('toWorldModel', () => {
  it('counts a city’s units, work and backlog', () => {
    const m = toWorldModel(snapshot({
      cities: [city('c', { trackedFiles: 900, backlog: [{ id: 'o', text: '', createdAt: 0 }], git: { branch: 'main', ahead: 0, behind: 0, changedFiles: 4, insertions: 0, deletions: 0 } }), city('d', { missing: true })],
      units: [unit('a', { status: 'working' }), unit('b'), unit('x', { cityId: 'd', status: 'working' })],
    }), { cityId: 'd' })
    expect(m.cities[0]).toMatchObject({ units: 2, working: 1, backlog: 1, changedFiles: 4, size: 3, missing: false })
    expect(m.cities[1]).toMatchObject({ units: 1, working: 1, backlog: 0, changedFiles: 0, size: 1, missing: true })
    expect(m).toMatchObject({ seed: 9, selectedCityId: 'd', selectedUnitId: undefined })
  })

  it('gives units their city’s color and only what the map shows of escorts', () => {
    const m = toWorldModel(snapshot({
      cities: [city('c', { color: 5 })],
      units: [unit('a', { escorts: [{ id: 'e', name: 'n', task: 't', status: 'done', startedAt: 0 }] }), unit('stray', { cityId: 'gone' })],
    }), { unitId: 'a' })
    expect(m.units[0]).toMatchObject({ color: 5, escorts: [{ id: 'e', status: 'done' }] })
    expect(m.units[1]!.color).toBe(0)
    expect(m.selectedUnitId).toBe('a')
  })

  it('picks the heaviest open loop, and the most pressing among equals', () => {
    const m = toWorldModel(snapshot({
      cities: [city('c')],
      units: [unit('a'), unit('b'), unit('quiet')],
      loops: [
        loop('1', { unitId: 'a', weight: 'housekeeping', kind: 'changes' }),
        loop('2', { unitId: 'a', weight: 'blocking', kind: 'question' }),
        loop('3', { unitId: 'a', weight: 'blocking', kind: 'permission' }),
        loop('4', { unitId: 'b', weight: 'blocking', kind: 'plan', state: 'snoozed' }),
        loop('5', { unitId: 'b', kind: 'reply' }),
        loop('6', { unitId: 'quiet', state: 'closed' }),
        loop('7', { kind: 'changes', weight: 'housekeeping' }),
      ],
    }), {})
    expect(m.units.map((u) => u.loop)).toEqual([{ kind: 'question', weight: 'blocking' }, { kind: 'reply', weight: 'attention' }, undefined])
    // A unit's loops are not the city's.
    expect(m.cities[0]!.loop).toEqual({ kind: 'changes', weight: 'housekeeping' })
  })

  it('does not touch the snapshot', () => {
    const s = snapshot({ cities: [city('c')], units: [unit('a')], loops: [loop('1', { unitId: 'a' })] })
    const copy = structuredClone(s)
    toWorldModel(s, {})
    expect(s).toEqual(copy)
  })
})

it('sizes cities by tracked files', () => {
  expect([undefined, 0, 79, 80, 499, 500, 2999, 3000, 1e6].map(citySize)).toEqual([1, 1, 1, 2, 2, 3, 3, 4, 4])
})

describe('territory', () => {
  it('gives contested hexes to the nearer city, then the older', () => {
    const held = territory([{ hex: { q: 0, r: 0 }, size: 4 }, { hex: { q: 4, r: 0 }, size: 4 }])
    expect(held.get('1,0')!.city).toBe(0)
    expect(held.get('2,0')!.city).toBe(0)
    expect(held.get('3,0')!.city).toBe(1)
  })
})

describe('standingPlaces', () => {
  it('keeps units apart when they share a hex, and out of the city’s walls', () => {
    const units = ['a', 'b', 'c'].map((id) => ({ ...toWorldModel(snapshot({ units: [unit(id, { hex: { q: 0, r: 0 } })] }), {}).units[0]! }))
    for (const cities of [[], [{ hex: { q: 0, r: 0 } }]]) {
      const places = [...standingPlaces({ cities, units }).values()]
      places.forEach((a, i) => places.slice(i + 1).forEach((b) => expect(Math.hypot(a.x - b.x, a.z - b.z)).toBeGreaterThan(0.4)))
      if (cities.length) for (const p of places) expect(Math.hypot(p.x, p.z)).toBeGreaterThan(0.8)
    }
  })
})
