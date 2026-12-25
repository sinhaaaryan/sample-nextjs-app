import { hexDistance, hexKey, hexSpiral, hexToWorld } from '@shared/hex'
import { describe, expect, it } from 'vitest'
import { knownDepth, knownDiscs } from './known'
import { CELLS, CHUNK, sampleIndex, STEP, SurfaceSampler } from './surface'
import { ClaimedTerrain, findPath, isLand, isPassable, Terrain } from './terrain'

const SEEDS = [1, 7, 42, 90210]
const region = [...hexSpiral({ q: 0, r: 0 }, 24)]
const cities = [{ q: 0, r: 0 }, { q: 6, r: -3 }, { q: -7, r: 2 }, { q: 1, r: 13 }]

describe('terrain', () => {
  it('is a function of the seed', () => {
    for (const seed of SEEDS) {
      const a = new Terrain(seed)
      const b = new Terrain(seed)
      // Asked in a different order, to catch hidden state.
      const backwards = [...region].reverse().map((h) => b.at(h)).reverse()
      expect(region.map((h) => a.at(h))).toEqual(backwards)
    }
    const kinds = (seed: number): string => region.map((h) => new Terrain(seed).at(h).relief[0]).join('')
    expect(kinds(1)).not.toBe(kinds(2))
  }, 20_000)

  it('has a varied home continent', () => {
    for (const seed of SEEDS) {
      const terrain = new Terrain(seed)
      const near = [...hexSpiral({ q: 0, r: 0 }, 9)].map((h) => terrain.at(h))
      const share = near.filter(isLand).length / near.length
      expect(share).toBeGreaterThan(0.45)
      const all = region.map((h) => terrain.at(h))
      for (const relief of ['water', 'flat', 'hills', 'mountain'] as const) expect(all.some((t) => t.relief === relief)).toBe(true)
      expect(all.some((t) => t.forest)).toBe(true)
    }
  })

  it('keeps existing land when a city is founded', () => {
    for (const seed of SEEDS) {
      const natural = new Terrain(seed)
      for (let n = 1; n < cities.length; n++) {
        const before = new ClaimedTerrain(natural, cities.slice(0, n), [])
        const after = new ClaimedTerrain(natural, cities.slice(0, n + 1), [])
        for (const hex of region) {
          if (hexKey(hex) === hexKey(cities[n]!)) continue
          if (isLand(before.at(hex))) expect(after.at(hex)).toEqual(before.at(hex))
          // New land only appears right at the new city.
          else if (hexDistance(hex, cities[n]!) > 2) expect(isLand(after.at(hex))).toBe(false)
        }
      }
    }
  })

  it('puts cities and units on passable land, wherever they are', () => {
    for (const seed of SEEDS) {
      const units = region.filter((_, i) => i % 97 === 0)
      const terrain = new ClaimedTerrain(new Terrain(seed), cities, units)
      for (const hex of [...cities, ...units]) expect(isPassable(terrain.at(hex))).toBe(true)
      for (const city of cities) for (const hex of hexSpiral(city, 1)) expect(isLand(terrain.at(hex))).toBe(true)
    }
  })

  it('shares rivers between overlapping regions', () => {
    const near = (seed: number, q: number): string[] => new Terrain(seed).riversNear({ q, r: 0 }, 6).map((r) => JSON.stringify(r))
    const found = SEEDS.flatMap((seed) => {
      const a = near(seed, 0)
      const b = new Set(near(seed, 3))
      return a.filter((r) => b.has(r))
    })
    expect(found.length).toBeGreaterThan(0)
  })
})

describe('surface', () => {
  const sampler = new SurfaceSampler(new ClaimedTerrain(new Terrain(7), cities, []))

  it('meets without a seam', () => {
    const left = sampler.chunk(-1, 0)
    const right = sampler.chunk(0, 0)
    for (let j = 0; j <= CELLS; j++) expect(left.heights[sampleIndex(CELLS, j)]).toBe(right.heights[sampleIndex(0, j)])
  })

  it('keeps occupied hexes above water', () => {
    for (const seed of SEEDS) {
      const surface = new SurfaceSampler(new ClaimedTerrain(new Terrain(seed), cities, []))
      for (const city of cities) {
        const { x, z } = hexToWorld(city)
        const cx = Math.floor(x / CHUNK)
        const cz = Math.floor(z / CHUNK)
        const chunk = surface.chunk(cx, cz)
        const at = sampleIndex(Math.round((x - cx * CHUNK) / STEP), Math.round((z - cz * CHUNK) / STEP))
        expect(chunk.heights[at]).toBeGreaterThan(0.05)
      }
    }
  })
})

describe('findPath', () => {
  it('walks adjacent passable hexes around obstacles', () => {
    const terrain = new ClaimedTerrain(new Terrain(7), cities, [])
    for (const to of cities.slice(1, 3)) {
      const path = findPath(terrain, cities[0]!, to)
      expect(path[0]).toEqual(cities[0])
      expect(path.at(-1)).toEqual(to)
      for (let i = 1; i < path.length; i++) expect(hexDistance(path[i - 1]!, path[i]!)).toBe(1)
    }
  })

  it('goes straight when there is no way over land', () => {
    const sea = { at: () => ({ relief: 'water', ground: 'grass', forest: false, depth: 1 }) as const }
    expect(findPath(sea, { q: 0, r: 0 }, { q: 4, r: -2 })).toHaveLength(5)
  })
})

describe('known world', () => {
  it('only grows as cities are added', () => {
    const before = knownDiscs(cities.slice(0, 2), [])
    const after = knownDiscs(cities, [])
    for (const hex of region) {
      const { x, z } = hexToWorld(hex)
      expect(knownDepth(after, x, z)).toBeGreaterThanOrEqual(knownDepth(before, x, z))
    }
  })
})
