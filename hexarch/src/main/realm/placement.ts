import { hexDistance, hexKey, hexSpiral } from '@shared/hex'
import type { Hex } from '@shared/types'

/** A city's land reaches this far. Cities are kept far enough apart that no two of them touch. */
export const TERRITORY_RADIUS = 3
export const CITY_SPACING = TERRITORY_RADIUS * 2 + 1

const FAR = 400

/** The free site nearest to `wish` that respects the spacing to every other city. */
export function placeCity(cities: readonly Hex[], occupied: readonly Hex[], wish: Hex = { q: 0, r: 0 }): Hex {
  const taken = new Set(occupied.map(hexKey))
  for (const hex of hexSpiral(wish, FAR)) {
    if (!taken.has(hexKey(hex)) && cities.every((city) => hexDistance(city, hex) >= CITY_SPACING)) return hex
  }
  throw new Error('There is no room left on the map.')
}

/** The free hex nearest to `around`. `occupied` includes the cities themselves. */
export function placeUnit(occupied: readonly Hex[], around: Hex): Hex {
  const taken = new Set(occupied.map(hexKey))
  for (const hex of hexSpiral(around, FAR)) if (!taken.has(hexKey(hex))) return hex
  throw new Error('There is no room left on the map.')
}
