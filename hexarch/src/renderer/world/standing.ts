import { hexKey, hexToWorld } from '@shared/hex'
import type { Hex } from '@shared/types'
import type { WorldUnit } from './types'

/** Hex centers, except that units sharing a hex spread out and units in a city stand before its gate. */
export function standingPlaces(model: { cities: readonly { hex: Hex }[]; units: readonly WorldUnit[] }): Map<string, { x: number; z: number; scale: number }> {
  const cities = new Set(model.cities.map((c) => hexKey(c.hex)))
  const groups = new Map<string, WorldUnit[]>()
  for (const unit of model.units) {
    const key = hexKey(unit.hex)
    const group = groups.get(key)
    if (group) group.push(unit)
    else groups.set(key, [unit])
  }
  const out = new Map<string, { x: number; z: number; scale: number }>()
  for (const [key, group] of groups) {
    const { x, z } = hexToWorld(group[0]!.hex)
    const inCity = cities.has(key)
    const n = group.length
    const scale = n === 1 ? (inCity ? 0.8 : 1) : n < 4 ? 0.72 : 0.5
    group.forEach((unit, i) => {
      if (inCity) out.set(unit.id, { x: x + (i - (n - 1) / 2) * Math.min(0.62, 1.5 / n), z: z + 0.98, scale })
      else if (n === 1) out.set(unit.id, { x, z, scale })
      else {
        const angle = Math.PI / 6 + (i / n) * Math.PI * 2
        out.set(unit.id, { x: x + Math.cos(angle) * 0.42, z: z + Math.sin(angle) * 0.38, scale })
      }
    })
  }
  return out
}
