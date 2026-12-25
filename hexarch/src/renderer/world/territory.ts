import { hexDistance, hexKey, hexSpiral } from '@shared/hex'
import type { Hex } from '@shared/types'
import type { WorldCity } from './types'

/** How many hexes a city's borders reach, by its size. */
const TERRITORY = { 1: 1, 2: 2, 3: 2, 4: 3 } as const

/** Which city holds each hex: the nearest one, the older one when equally near. */
export function territory(cities: readonly Pick<WorldCity, 'hex' | 'size'>[]): Map<string, { hex: Hex; city: number }> {
  const out = new Map<string, { hex: Hex; city: number; distance: number }>()
  cities.forEach((c, city) => {
    for (const hex of hexSpiral(c.hex, TERRITORY[c.size])) {
      const distance = hexDistance(hex, c.hex)
      const held = out.get(hexKey(hex))
      if (!held || distance < held.distance) out.set(hexKey(hex), { hex, city, distance })
    }
  })
  return out
}

