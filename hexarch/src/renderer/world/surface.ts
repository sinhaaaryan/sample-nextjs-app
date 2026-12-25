import { hexKey, hexNeighbors, hexToWorld, worldToHex } from '@shared/hex'
import type { Hex } from '@shared/types'
import { clamp, hash2, lerp, smoothstep } from './random'
import { isPassable, type ClaimedTerrain, type RiverPath } from './terrain'

/**
 * Turns hexes into a continuous painted landscape: heights, ground weights and rivers sampled on a grid.
 * The mesh, the water shader and everything that stands on the ground read the same samples.
 */

export const CHUNK = 16
export const STEP = 0.16
/** Cells along a chunk's side. */
export const CELLS = Math.round(CHUNK / STEP)
/** Samples along a side: one extra ring outside the chunk, so that normals match across seams. */
export const SAMPLES = CELLS + 3

export interface ChunkSurface {
  cx: number
  cz: number
  /** Sea level is 0. */
  heights: Float32Array
  /** Distance to the nearest river bank, negative in the river. */
  river: Float32Array
  /** Four per sample: plains, desert, forest, mountain. */
  weights: Uint8Array
}

export const sampleIndex = (i: number, j: number): number => (j + 1) * SAMPLES + i + 1

interface HexShape {
  x: number
  z: number
  base: number
  mountain: number
  hills: number
  plains: number
  desert: number
  forest: number
  /** Passable ground is level in the middle, so that figures stand rather than hang. */
  standing: boolean
  /** Mountains only: height of the summit, which is off center so that ranges do not look planted. */
  peak: number
  summitX: number
  summitZ: number
  middle?: number
  around?: HexShape[]
}

const REACH = 1.78
const FAR_FROM_RIVER = 2

export class SurfaceSampler {
  private readonly terrain: ClaimedTerrain
  private readonly shapes = new Map<string, HexShape>()
  // Scratch for `sample`, which runs a few hundred thousand times per region.
  private height = 0
  private plains = 0
  private desert = 0
  private forest = 0
  private mountain = 0

  constructor(terrain: ClaimedTerrain) {
    this.terrain = terrain
  }

  chunk(cx: number, cz: number): ChunkSurface {
    const heights = new Float32Array(SAMPLES * SAMPLES)
    const weights = new Uint8Array(SAMPLES * SAMPLES * 4)
    const river = this.rasterizeRivers(cx, cz)
    for (let j = -1; j < SAMPLES - 1; j++) {
      for (let i = -1; i < SAMPLES - 1; i++) {
        const at = sampleIndex(i, j)
        this.sample(cx * CHUNK + i * STEP, cz * CHUNK + j * STEP)
        const bank = river[at]!
        // Carve a valley, so that rivers lie in the land instead of being painted over hills.
        heights[at] = this.height > 0.03 ? lerp(0.03, this.height, smoothstep(-0.02, 0.45, bank)) : this.height
        weights[at * 4] = this.plains * 255
        weights[at * 4 + 1] = this.desert * 255
        weights[at * 4 + 2] = this.forest * 255
        weights[at * 4 + 3] = this.mountain * 255
      }
    }
    return { cx, cz, heights, river, weights }
  }

  private shape(hex: Hex): HexShape {
    const key = hexKey(hex)
    let s = this.shapes.get(key)
    if (s) return s
    const t = this.terrain.at(hex)
    const jitter = hash2(hex.q, hex.r, this.terrain.natural.seed + 5)
    const { x, z } = hexToWorld(hex)
    s = {
      x,
      z,
      base: { water: -0.19 - 0.7 * t.depth, flat: 0.15, hills: 0.2, mountain: 0.34 }[t.relief],
      mountain: t.relief === 'mountain' ? 1 : 0,
      hills: t.relief === 'hills' ? 1 : 0,
      plains: t.ground === 'plains' ? 1 : 0,
      desert: t.ground === 'desert' ? 1 : 0,
      forest: t.forest ? 1 : 0,
      standing: isPassable(t),
      peak: 1.15 + 0.85 * jitter,
      summitX: x + 0.4 * (hash2(hex.q, hex.r, this.terrain.natural.seed + 6) - 0.5),
      summitZ: z + 0.4 * (hash2(hex.q, hex.r, this.terrain.natural.seed + 7) - 0.5),
    }
    this.shapes.set(key, s)
    return s
  }

  private neighborhood(hex: Hex): HexShape[] {
    const own = this.shape(hex)
    return (own.around ??= [own, ...hexNeighbors(hex).map((n) => this.shape(n))])
  }

  private sample(x: number, z: number): void {
    const own = this.shape(worldToHex(x, z))
    this.blend(x, z)
    if (!own.standing) return
    const d = Math.hypot(x - own.x, z - own.z)
    if (d >= 0.62) return
    if (own.middle === undefined) {
      const { height, plains, desert, forest, mountain } = this
      this.blend(own.x, own.z)
      own.middle = Math.max(this.height, 0.12)
      Object.assign(this, { height, plains, desert, forest, mountain })
    }
    this.height = lerp(own.middle, this.height, smoothstep(0.3, 0.62, d))
  }

  /** Mixes the surrounding hexes at a slightly displaced point, which is what makes coasts and biomes organic. */
  private blend(x: number, z: number): void {
    const natural = this.terrain.natural
    const wx = x + 0.23 * natural.detail(6, x * 0.62, z * 0.62) + 0.07 * natural.detail(6, x * 1.9, z * 1.9)
    const wz = z + 0.23 * natural.detail(6, x * 0.62 + 31, z * 0.62) + 0.07 * natural.detail(6, x * 1.9, z * 1.9 + 17)
    let total = 0
    let base = 0
    let mountain = 0
    let hills = 0
    let plains = 0
    let desert = 0
    let forest = 0
    let peak = 0
    for (const s of this.neighborhood(worldToHex(wx, wz))) {
      const near = 1 - Math.hypot(wx - s.x, wz - s.z) / REACH
      if (near <= 0) continue
      const w = near * near
      total += w
      base += w * s.base
      mountain += w * s.mountain
      hills += w * s.hills
      plains += w * s.plains
      desert += w * s.desert
      forest += w * s.forest
      if (s.mountain) {
        const cone = 1 - Math.hypot(x - s.summitX, z - s.summitZ) / 1.24
        if (cone > 0) peak = Math.max(peak, s.peak * cone ** 1.2)
      }
    }
    base /= total
    mountain /= total
    hills /= total
    let height = base
    if (base > -0.05) height += 0.025 * natural.detail(7, x * 0.45, z * 0.45)
    if (hills > 0.02) {
      const swell = 0.5 + 0.5 * natural.detail(7, x * 0.62 + 50, z * 0.62)
      height += smoothstep(0.1, 0.8, hills) * (0.06 + 0.42 * swell)
    }
    if (mountain > 0.02) {
      // Ridges running down from the summits, with smaller crags on them.
      const m = smoothstep(0.05, 0.7, mountain)
      const n = natural.detail(7, x * 0.72, z * 0.72)
      const spur = 1 - Math.abs(n)
      const crag = natural.detail(6, x * 1.5 + 11, z * 1.5)
      height += m * (0.12 + 0.26 * spur * spur) + peak * (0.8 + 0.2 * spur * spur) + 0.09 * crag * Math.min(1, peak)
    }
    this.height = height
    this.plains = clamp(plains / total, 0, 1)
    this.desert = clamp(desert / total, 0, 1)
    this.forest = clamp(forest / total, 0, 1)
    this.mountain = mountain
  }

  private rasterizeRivers(cx: number, cz: number): Float32Array {
    const out = new Float32Array(SAMPLES * SAMPLES).fill(FAR_FROM_RIVER)
    const x0 = cx * CHUNK
    const z0 = cz * CHUNK
    const middle = worldToHex(x0 + CHUNK / 2, z0 + CHUNK / 2)
    for (const river of this.terrain.natural.riversNear(middle, 9)) {
      const course = this.meander(river)
      for (let k = 1; k < course.length; k++) {
        const a = course[k - 1]!
        const b = course[k]!
        const toCell = (v: number, origin: number): number => (v - origin) / STEP
        const i0 = Math.max(-1, Math.floor(toCell(Math.min(a.x, b.x) - 0.9, x0)))
        const i1 = Math.min(SAMPLES - 2, Math.ceil(toCell(Math.max(a.x, b.x) + 0.9, x0)))
        const j0 = Math.max(-1, Math.floor(toCell(Math.min(a.z, b.z) - 0.9, z0)))
        const j1 = Math.min(SAMPLES - 2, Math.ceil(toCell(Math.max(a.z, b.z) + 0.9, z0)))
        for (let j = j0; j <= j1; j++) {
          for (let i = i0; i <= i1; i++) {
            const d = segmentDistance(x0 + i * STEP, z0 + j * STEP, a, b) - lerp(a.width, b.width, 0.5)
            const at = sampleIndex(i, j)
            if (d < out[at]!) out[at] = d
          }
        }
      }
    }
    return out
  }

  /** Rounds the hex corners off a river and lets it wander a little. */
  private meander(river: RiverPath): { x: number; z: number; width: number }[] {
    const natural = this.terrain.natural
    let points = river.points.map((p, i) => ({ ...p, width: Math.min(0.14, 0.075 + 0.008 * i) }))
    for (let pass = 0; pass < 3; pass++) {
      const next = [points[0]!]
      for (let i = 1; i < points.length; i++) {
        const a = points[i - 1]!
        const b = points[i]!
        for (const t of [0.25, 0.75]) {
          next.push({ x: lerp(a.x, b.x, t), z: lerp(a.z, b.z, t), width: lerp(a.width, b.width, t) })
        }
      }
      next.push(points.at(-1)!)
      points = next
    }
    return points.map((p) => ({
      x: p.x + 0.15 * natural.detail(6, p.x * 1.1, p.z * 1.1),
      z: p.z + 0.15 * natural.detail(6, p.x * 1.1 + 23, p.z * 1.1),
      width: p.width,
    }))
  }
}

function segmentDistance(x: number, z: number, a: { x: number; z: number }, b: { x: number; z: number }): number {
  const dx = b.x - a.x
  const dz = b.z - a.z
  const t = clamp(((x - a.x) * dx + (z - a.z) * dz) / (dx * dx + dz * dz || 1), 0, 1)
  return Math.hypot(x - a.x - dx * t, z - a.z - dz * t)
}
