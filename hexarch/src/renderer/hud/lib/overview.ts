import type { Loop, RealmSnapshot, Unit } from '@shared/types'
import { statusOf } from './format'

export type SortKey = 'needs' | 'name' | 'city' | 'engine' | 'status' | 'context' | 'cost' | 'activity'
export type StatusFilter = 'all' | 'needs' | 'working' | 'idle'

export interface UnitRow {
  unit: Unit
  city: string
  loop?: Loop
}

const WEIGHT = { blocking: 0, attention: 1, housekeeping: 2 } as const
const STATUS = { waiting: 0, failed: 1, working: 2, starting: 3, idle: 4, dormant: 5 } as const

export function unitRows(snapshot: RealmSnapshot): UnitRow[] {
  const cities = new Map(snapshot.cities.map((c) => [c.id, c.name]))
  const loops = new Map<string, Loop>()
  for (const l of snapshot.loops) if (l.state === 'open' && l.unitId && !loops.has(l.unitId)) loops.set(l.unitId, l)
  return snapshot.units.map((unit) => ({ unit, city: cities.get(unit.cityId) ?? '', loop: loops.get(unit.id) }))
}

const share = (u: Unit): number => (u.context && u.context.window ? u.context.used / u.context.window : 0)

const COMPARE: Record<SortKey, (a: UnitRow, b: UnitRow) => number> = {
  needs: (a, b) => (a.loop ? WEIGHT[a.loop.weight] : 3) - (b.loop ? WEIGHT[b.loop.weight] : 3) || (a.loop?.openedAt ?? 0) - (b.loop?.openedAt ?? 0),
  name: (a, b) => a.unit.name.localeCompare(b.unit.name),
  city: (a, b) => a.city.localeCompare(b.city),
  engine: (a, b) => a.unit.engine.localeCompare(b.unit.engine),
  status: (a, b) => STATUS[statusOf(a.unit)] - STATUS[statusOf(b.unit)],
  context: (a, b) => share(b.unit) - share(a.unit),
  cost: (a, b) => (b.unit.usage.costUsd ?? 0) - (a.unit.usage.costUsd ?? 0),
  activity: (a, b) => b.unit.lastActivityAt - a.unit.lastActivityAt,
}

export function arrange(rows: readonly UnitRow[], options: { sort: SortKey; reverse: boolean; text: string; status: StatusFilter }): UnitRow[] {
  const words = options.text.toLowerCase().split(/\s+/).filter(Boolean)
  const shown = rows.filter(({ unit, city, loop }) => {
    if (options.status === 'needs' && !loop) return false
    if (options.status === 'working' && unit.status !== 'working' && unit.status !== 'starting') return false
    if (options.status === 'idle' && statusOf(unit) === 'waiting') return false
    if (options.status === 'idle' && unit.status !== 'idle' && unit.status !== 'dormant') return false
    const all = `${unit.name} ${city} ${unit.engine} ${unit.objective} ${unit.activity} ${unit.worktree?.branch ?? ''}`.toLowerCase()
    return words.every((w) => all.includes(w))
  })
  const compare = COMPARE[options.sort]
  return shown.sort((a, b) => (compare(a, b) || a.unit.name.localeCompare(b.unit.name)) * (options.reverse ? -1 : 1))
}
