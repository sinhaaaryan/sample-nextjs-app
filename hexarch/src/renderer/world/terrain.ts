import { hexDistance, hexKey, hexNeighbors, hexSpiral, hexToWorld } from '@shared/hex'
import type { Hex } from '@shared/types'
import { createNoise2D } from 'simplex-noise'
import { hash2, lerp, mulberry32 } from './random'

/**
 * What each hex is made of, as a pure function of the seed and the hex. Nothing here depends on which
 * cities exist, so founding one can never reshuffle the land; `claimedTerrain` only adds to it.
 */
export interface TerrainHex {
  relief: 'water' | 'flat' | 'hills' | 'mountain'
  ground: 'grass' | 'plains' | 'desert'
  forest: boolean
  /** Water only: 0 at the coast to 1 in the open ocean. */
  depth: number
}

export interface TerrainSource {
  at(hex: Hex): TerrainHex
}

export const isLand = (t: TerrainHex): boolean => t.relief !== 'water'

/** Units cannot be sent onto open water or a peak. */
export const isPassable = (t: TerrainHex): boolean => t.relief === 'flat' || t.relief === 'hills'

/** Hexes a river can run through before it must have reached the sea. */
const MAX_RIVER = 22

/** A hex corner. Every corner is the north or south tip of exactly one pointy-top hex. */
interface Corner {
  q: number
  r: number
  south: boolean
}

export interface RiverPath {
  id: string
  points: { x: number; z: number }[]
}

export class Terrain implements TerrainSource {
  readonly seed: number
  private readonly noise: ((x: number, y: number) => number)[]
  private readonly hexes = new Map<string, TerrainHex>()
  private readonly rivers = new Map<string, RiverPath | null>()

  constructor(seed: number) {
    this.seed = seed
    const random = mulberry32(seed)
    this.noise = Array.from({ length: 8 }, () => createNoise2D(random))
  }

  at(hex: Hex): TerrainHex {
    const key = hexKey(hex)
    let t = this.hexes.get(key)
    if (!t) this.hexes.set(key, (t = this.generate(hex)))
    return t
  }

  /** Fine noise for the surface builder, so that it shares the seed. Channels 6 and 7 are not used for hexes. */
  detail(channel: 6 | 7, x: number, z: number): number {
    return this.noise[channel]!(x, z)
  }

  /** Above 0 is land. A dome around the origin guarantees a home continent; noise shapes its coast. */
  private continent(x: number, z: number): number {
    const dome = 0.62 * Math.exp(-(x * x + z * z) / (20 * 20)) - 0.12
    return dome + 0.46 * this.noise[0]!(x * 0.024, z * 0.024) + 0.36 * this.noise[1]!(x * 0.058, z * 0.058)
  }

  /** 0 to 1, peaking along winding lines: mountain ranges rather than scattered peaks. */
  private ridge(x: number, z: number): number {
    const bend = 5 * this.noise[2]!(x * 0.03, z * 0.03)
    return 1 - Math.abs(this.noise[3]!((x + bend) * 0.034, (z - bend) * 0.034))
  }

  private generate(hex: Hex): TerrainHex {
    const { x, z } = hexToWorld(hex)
    const land = this.continent(x, z) + 0.09 * this.noise[1]!(x * 0.19 + 40, z * 0.19)
    const wet = this.noise[4]!(x * 0.034, z * 0.034) + 0.35 * this.noise[4]!(x * 0.11 + 9, z * 0.11)
    const ground = wet > -0.12 ? 'grass' : wet > -0.62 ? 'plains' : 'desert'
    if (land <= 0) return { relief: 'water', ground, forest: false, depth: Math.min(1, 0.15 - land * 3.2) }

    const ridge = this.ridge(x, z)
    const roll = hash2(hex.q, hex.r, this.seed)
    const bumps = this.noise[2]!(x * 0.13 + 70, z * 0.13)
    const mountain = land > 0.1 && ridge > 0.925 - 0.05 * bumps && roll > 0.16
    const hills = !mountain && ((ridge > 0.84 && roll > 0.35) || bumps > 0.62)
    const woods = this.noise[5]!(x * 0.075, z * 0.075) + 0.5 * wet + 0.5 * (roll - 0.5)
    return {
      relief: mountain ? 'mountain' : hills ? 'hills' : 'flat',
      ground,
      forest: !mountain && ground !== 'desert' && woods > 0.42,
      depth: 0,
    }
  }

  /** The river springing from this hex, if one does and it finds the sea. */
  private riverFrom(source: Hex): RiverPath | null {
    const key = hexKey(source)
    const known = this.rivers.get(key)
    if (known !== undefined) return known
    let river: RiverPath | null = null
    if (this.at(source).relief === 'mountain' && hash2(source.q, source.r, this.seed + 1) < 0.42) {
      const course = this.descend({ ...source, south: hash2(source.q, source.r, this.seed + 2) < 0.5 })
      if (course) {
        const mouth = cornerHexes(course.at(-1)!).find((h) => !isLand(this.at(h)))!
        river = { id: key, points: [...course.map(cornerToWorld), hexToWorld(mouth)] }
      }
    }
    this.rivers.set(key, river)
    return river
  }

  /**
   * Always steps to the lowest neighbouring corner. Having no memory is what makes two rivers that meet
   * share the rest of their course.
   */
  private descend(start: Corner): Corner[] | null {
    const course = [start]
    let at = start
    let height = this.cornerHeight(at)
    while (course.length < MAX_RIVER) {
      let next: Corner | undefined
      let lowest = height
      for (const c of cornerNeighbors(at)) {
        const h = this.cornerHeight(c)
        if (h < lowest) {
          lowest = h
          next = c
        }
      }
      if (!next) return null
      course.push(next)
      if (cornerHexes(next).some((h) => !isLand(this.at(h)))) return course.length > 5 ? course : null
      at = next
      height = lowest
    }
    return null
  }

  private cornerHeight(c: Corner): number {
    const { x, z } = cornerToWorld(c)
    return this.continent(x, z) + 0.35 * Math.max(0, this.ridge(x, z) - 0.75)
  }

  /** Every river that can pass within `radius` hexes of `center`, whatever region is being built. */
  riversNear(center: Hex, radius: number): RiverPath[] {
    const out: RiverPath[] = []
    for (const hex of hexSpiral(center, radius + MAX_RIVER)) {
      const river = this.riverFrom(hex)
      if (river) out.push(river)
    }
    return out
  }
}

function cornerToWorld(c: Corner): { x: number; z: number } {
  const { x, z } = hexToWorld(c)
  return { x, z: z + (c.south ? 1 : -1) }
}

function cornerNeighbors({ q, r, south }: Corner): Corner[] {
  return south
    ? [{ q, r: r + 1, south: false }, { q: q - 1, r: r + 1, south: false }, { q: q - 1, r: r + 2, south: false }]
    : [{ q, r: r - 1, south: true }, { q: q + 1, r: r - 1, south: true }, { q: q + 1, r: r - 2, south: true }]
}

function cornerHexes({ q, r, south }: Corner): Hex[] {
  return south
    ? [{ q, r }, { q, r: r + 1 }, { q: q - 1, r: r + 1 }]
    : [{ q, r }, { q, r: r - 1 }, { q: q + 1, r: r - 1 }]
}

/**
 * The natural terrain plus what its inhabitants require: a city stands on level ground with land around
 * it, and whatever a unit stands on is passable. Only ever turns water into land, except for the very hex
 * a city or unit occupies.
 */
export class ClaimedTerrain implements TerrainSource {
  readonly natural: Terrain
  /** Differs exactly when the resulting terrain differs. */
  readonly signature: string
  private readonly claims = new Map<string, TerrainHex>()

  constructor(natural: Terrain, cities: readonly Hex[], units: readonly Hex[]) {
    this.natural = natural
    for (const city of cities) {
      for (const hex of hexSpiral(city, 2)) {
        const distance = hexDistance(city, hex)
        const base = natural.at(hex)
        if (distance === 0) this.claims.set(hexKey(hex), { ...base, relief: 'flat', forest: false, depth: 0 })
        else if (!isLand(base) && !this.claims.has(hexKey(hex)) && (distance === 1 || hash2(hex.q, hex.r, natural.seed + 3) < 0.4)) {
          this.claims.set(hexKey(hex), { ...base, relief: 'flat', ground: 'grass', depth: 0 })
        }
      }
    }
    for (const unit of units) {
      const base = this.claims.get(hexKey(unit)) ?? natural.at(unit)
      if (base.relief === 'water') this.claims.set(hexKey(unit), { ...base, relief: 'flat', ground: 'grass', depth: 0 })
      else if (base.relief === 'mountain') this.claims.set(hexKey(unit), { ...base, relief: 'hills' })
    }
    this.signature = [...this.claims].map(([key, t]) => `${key}:${t.relief}`).sort().join(' ')
  }

  /** Hexes whose terrain is not the natural one. */
  get claimed(): ReadonlyMap<string, TerrainHex> {
    return this.claims
  }

  at(hex: Hex): TerrainHex {
    const t = this.claims.get(hexKey(hex)) ?? this.natural.at(hex)
    if (t.depth > 0 && hexNeighbors(hex).some((n) => isLand(this.claims.get(hexKey(n)) ?? this.natural.at(n)))) {
      return { ...t, depth: 0 }
    }
    return t
  }
}

const cache = new Map<number, Terrain>()

/** Terrain is expensive to derive and immutable, so the canvas and the minimap share it. */
export function terrainFor(seed: number): Terrain {
  let t = cache.get(seed)
  if (!t) {
    cache.clear()
    cache.set(seed, (t = new Terrain(seed)))
  }
  return t
}

/** Shortest walk over passable land, both ends included; a straight line if there is none nearby. */
export function findPath(terrain: TerrainSource, from: Hex, to: Hex): Hex[] {
  const direct = hexDistance(from, to)
  const goal = hexKey(to)
  const cameFrom = new Map<string, Hex | null>([[hexKey(from), null]])
  let frontier = [from]
  for (let steps = 0; steps < direct + 8 && frontier.length && !cameFrom.has(goal); steps++) {
    const next: Hex[] = []
    for (const hex of frontier) {
      // Nearest to the goal first, so that among equal paths the straightest wins.
      const around = hexNeighbors(hex).sort((a, b) => hexDistance(a, to) - hexDistance(b, to))
      for (const n of around) {
        const key = hexKey(n)
        if (cameFrom.has(key) || hexDistance(n, to) > direct + 4) continue
        if (key !== goal && !isPassable(terrain.at(n))) continue
        cameFrom.set(key, hex)
        next.push(n)
      }
    }
    frontier = next
  }
  if (!cameFrom.has(goal)) return hexLine(from, to)
  const path: Hex[] = []
  for (let hex: Hex | null | undefined = to; hex; hex = cameFrom.get(hexKey(hex))) path.unshift(hex)
  return path
}

function hexLine(a: Hex, b: Hex): Hex[] {
  const n = hexDistance(a, b)
  const out: Hex[] = [a]
  let at = a
  for (let i = 1; i <= n; i++) {
    const ideal = { q: lerp(a.q, b.q, i / n), r: lerp(a.r, b.r, i / n) }
    at = hexNeighbors(at).reduce((best, h) => (distanceTo(h, ideal, b) < distanceTo(best, ideal, b) ? h : best))
    out.push(at)
  }
  return out
}

/** Progress towards the end first, closeness to the ideal line second. */
const distanceTo = (h: Hex, ideal: Hex, end: Hex): number =>
  hexDistance(h, end) * 10 + Math.abs(h.q - ideal.q) + Math.abs(h.r - ideal.r)
