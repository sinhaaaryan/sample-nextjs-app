import type { City, Loop, LoopWeight, RealmSnapshot } from '@shared/types'
import type { WorldCity, WorldModel } from './types'

const WEIGHT: Record<LoopWeight, number> = { blocking: 3, attention: 2, housekeeping: 1 }

/** The first of the heaviest: the realm lists loops most pressing first. */
function heaviest(loops: Loop[]): WorldCity['loop'] {
  let best: Loop | undefined
  for (const loop of loops) if (!best || WEIGHT[loop.weight] > WEIGHT[best.weight]) best = loop
  return best && { kind: best.kind, weight: best.weight }
}

export function citySize(trackedFiles: City['trackedFiles']): WorldCity['size'] {
  const files = trackedFiles ?? 0
  return files < 80 ? 1 : files < 500 ? 2 : files < 3000 ? 3 : 4
}

function groupBy<T>(items: T[], key: (item: T) => string | undefined): Map<string, T[]> {
  const out = new Map<string, T[]>()
  for (const item of items) {
    const k = key(item)
    if (k === undefined) continue
    const group = out.get(k)
    if (group) group.push(item)
    else out.set(k, [item])
  }
  return out
}

export function toWorldModel(snapshot: RealmSnapshot, selection: { unitId?: string; cityId?: string }): WorldModel {
  const open = snapshot.loops.filter((l) => l.state === 'open')
  const unitLoops = groupBy(open, (l) => l.unitId)
  const cityLoops = groupBy(open, (l) => (l.unitId ? undefined : l.cityId))
  const garrisons = groupBy(snapshot.units, (u) => u.cityId)
  const colors = new Map(snapshot.cities.map((c) => [c.id, c.color]))

  return {
    seed: snapshot.seed,
    cities: snapshot.cities.map((c) => {
      const units = garrisons.get(c.id) ?? []
      return {
        id: c.id,
        name: c.name,
        hex: c.hex,
        color: c.color,
        size: citySize(c.trackedFiles),
        units: units.length,
        working: units.filter((u) => u.status === 'working').length,
        backlog: c.backlog.length,
        changedFiles: c.git?.changedFiles ?? 0,
        loop: heaviest(cityLoops.get(c.id) ?? []),
        missing: c.missing ?? false,
      }
    }),
    units: snapshot.units.map((u) => ({
      id: u.id,
      name: u.name,
      cityId: u.cityId,
      hex: u.hex,
      color: colors.get(u.cityId) ?? 0,
      engine: u.engine,
      status: u.status,
      activity: u.inTerminal ? 'In its terminal' : u.activity,
      escorts: u.escorts.map((e) => ({ id: e.id, status: e.status })),
      loop: heaviest(unitLoops.get(u.id) ?? []),
    })),
    selectedUnitId: selection.unitId,
    selectedCityId: selection.cityId,
  }
}
