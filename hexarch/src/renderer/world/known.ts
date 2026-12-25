import { hexToWorld } from '@shared/hex'
import type { Hex } from '@shared/types'
import { CHUNK } from './surface'

/**
 * The known world: discs of explored land around the origin, cities and units. Beyond it the atlas is
 * still blank.
 */
export interface Disc {
  x: number
  z: number
  radius: number
}

const HOME_RADIUS = 13
const CITY_RADIUS = 11.5
const UNIT_RADIUS = 7

/** How far beyond the known edge land is still sketched in ink before the parchment goes blank. */
export const SKETCH = 7

export function knownDiscs(cities: readonly Hex[], units: readonly Hex[]): Disc[] {
  const disc = (hex: Hex, radius: number): Disc => ({ ...hexToWorld(hex), radius })
  return [disc({ q: 0, r: 0 }, HOME_RADIUS), ...cities.map((h) => disc(h, CITY_RADIUS)), ...units.map((h) => disc(h, UNIT_RADIUS))]
}

/** Signed distance to the known edge, positive inside. */
export function knownDepth(discs: readonly Disc[], x: number, z: number): number {
  let best = -Infinity
  for (const d of discs) best = Math.max(best, d.radius - Math.hypot(x - d.x, z - d.z))
  return best
}

export interface ChunkRect {
  cx0: number
  cz0: number
  /** Exclusive. */
  cx1: number
  cz1: number
}

export function chunkRect(discs: readonly Disc[]): ChunkRect {
  const pad = SKETCH + 1
  const floor = (v: number): number => Math.floor(v / CHUNK)
  return {
    cx0: Math.min(...discs.map((d) => floor(d.x - d.radius - pad))),
    cz0: Math.min(...discs.map((d) => floor(d.z - d.radius - pad))),
    cx1: Math.max(...discs.map((d) => floor(d.x + d.radius + pad))) + 1,
    cz1: Math.max(...discs.map((d) => floor(d.z + d.radius + pad))) + 1,
  }
}

/** Whether any of a chunk is known, or close enough to be sketched. */
export function chunkVisible(discs: readonly Disc[], cx: number, cz: number): boolean {
  return discs.some((d) => {
    const x = Math.max(cx * CHUNK, Math.min(d.x, (cx + 1) * CHUNK))
    const z = Math.max(cz * CHUNK, Math.min(d.z, (cz + 1) * CHUNK))
    return Math.hypot(x - d.x, z - d.z) < d.radius + SKETCH
  })
}
