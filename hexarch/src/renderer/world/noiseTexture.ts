import { DataTexture, LinearFilter, LinearMipmapLinearFilter, RepeatWrapping, RGBAFormat } from 'three'
import { hash2, lerp } from './random'

const SIZE = 256

/** Tileable value noise with quintic interpolation; `period` lattice cells span the texture. */
function valueNoise(x: number, y: number, period: number, salt: number): number {
  const x0 = Math.floor(x)
  const y0 = Math.floor(y)
  const fade = (t: number): number => t * t * t * (t * (t * 6 - 15) + 10)
  const u = fade(x - x0)
  const v = fade(y - y0)
  const at = (i: number, j: number): number => hash2((x0 + i) % period, (y0 + j) % period, salt)
  return lerp(lerp(at(0, 0), at(1, 0), u), lerp(at(0, 1), at(1, 1), u), v)
}

function fbm(x: number, y: number, period: number, octaves: number, salt: number): number {
  let sum = 0
  let amplitude = 0.5
  let total = 0
  for (let o = 0; o < octaves; o++) {
    const p = period << o
    sum += amplitude * valueNoise((x / SIZE) * p, (y / SIZE) * p, p, salt + o)
    total += amplitude
    amplitude *= 0.55
  }
  return sum / total
}

/**
 * The brush: one tiling texture sampled at several scales by the ground, water, parchment and clouds.
 * R broad blotches, G fine grain, BA the slope of R for painterly bump shading.
 */
export function createNoiseTexture(): DataTexture {
  const broad = new Float32Array(SIZE * SIZE)
  for (let y = 0; y < SIZE; y++) for (let x = 0; x < SIZE; x++) broad[y * SIZE + x] = fbm(x, y, 5, 5, 11)
  let min = Infinity
  let max = -Infinity
  for (const v of broad) {
    min = Math.min(min, v)
    max = Math.max(max, v)
  }
  const data = new Uint8Array(SIZE * SIZE * 4)
  const wrap = (v: number): number => (v + SIZE) % SIZE
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      const i = (y * SIZE + x) * 4
      const at = (dx: number, dy: number): number => broad[wrap(y + dy) * SIZE + wrap(x + dx)]!
      data[i] = ((at(0, 0) - min) / (max - min)) * 255
      data[i + 1] = fbm(x, y, 24, 3, 51) * 255
      data[i + 2] = 127.5 + Math.max(-127, Math.min(127, (at(1, 0) - at(-1, 0)) * 1400))
      data[i + 3] = 127.5 + Math.max(-127, Math.min(127, (at(0, 1) - at(0, -1)) * 1400))
    }
  }
  const texture = new DataTexture(data, SIZE, SIZE, RGBAFormat)
  texture.wrapS = texture.wrapT = RepeatWrapping
  texture.magFilter = LinearFilter
  texture.minFilter = LinearMipmapLinearFilter
  texture.generateMipmaps = true
  texture.anisotropy = 4
  texture.needsUpdate = true
  return texture
}
