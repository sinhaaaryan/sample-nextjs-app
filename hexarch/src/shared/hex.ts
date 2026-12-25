import type { Hex } from './types'

/** Pointy-top axial hexes. World units: x right, z towards the viewer. */
export const HEX_SIZE = 1

const DIRECTIONS: readonly Hex[] = [
  { q: 1, r: 0 }, { q: 1, r: -1 }, { q: 0, r: -1 },
  { q: -1, r: 0 }, { q: -1, r: 1 }, { q: 0, r: 1 },
]

export const hexKey = (h: Hex): string => `${h.q},${h.r}`

export const hexEquals = (a: Hex, b: Hex): boolean => a.q === b.q && a.r === b.r

export const hexAdd = (a: Hex, b: Hex): Hex => ({ q: a.q + b.q, r: a.r + b.r })

export function hexDistance(a: Hex, b: Hex): number {
  const dq = a.q - b.q
  const dr = a.r - b.r
  return (Math.abs(dq) + Math.abs(dr) + Math.abs(dq + dr)) / 2
}

export const hexNeighbors = (h: Hex): Hex[] => DIRECTIONS.map((d) => hexAdd(h, d))

export function hexToWorld(h: Hex, size = HEX_SIZE): { x: number; z: number } {
  return { x: size * Math.sqrt(3) * (h.q + h.r / 2), z: size * 1.5 * h.r }
}

export function worldToHex(x: number, z: number, size = HEX_SIZE): Hex {
  const r = (2 / 3) * (z / size)
  return hexRound((Math.sqrt(3) / 3) * (x / size) - r / 2, r)
}

function hexRound(q: number, r: number): Hex {
  const s = -q - r
  let rq = Math.round(q)
  let rr = Math.round(r)
  const rs = Math.round(s)
  const dq = Math.abs(rq - q)
  const dr = Math.abs(rr - r)
  const ds = Math.abs(rs - s)
  if (dq > dr && dq > ds) rq = -rr - rs
  else if (dr > ds) rr = -rq - rs
  // `+ 0` turns -0 into 0 so that keys and equality stay stable.
  return { q: rq + 0, r: rr + 0 }
}

/** The hexes exactly `radius` steps away. */
export function hexRing(center: Hex, radius: number): Hex[] {
  if (radius === 0) return [center]
  const out: Hex[] = []
  let h: Hex = { q: center.q + DIRECTIONS[4]!.q * radius, r: center.r + DIRECTIONS[4]!.r * radius }
  for (const d of DIRECTIONS) {
    for (let i = 0; i < radius; i++) {
      out.push(h)
      h = hexAdd(h, d)
    }
  }
  return out
}

/** Center first, then ring by ring. */
export function* hexSpiral(center: Hex, maxRadius: number): Generator<Hex> {
  for (let radius = 0; radius <= maxRadius; radius++) yield* hexRing(center, radius)
}
