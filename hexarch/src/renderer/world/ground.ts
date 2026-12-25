import { hexDistance, hexKey, hexSpiral, hexToWorld, worldToHex } from '@shared/hex'
import type { Hex } from '@shared/types'
import {
  BufferAttribute, BufferGeometry, Color, DataTexture, DataUtils, Group, HalfFloatType, InstancedMesh, LinearFilter, Matrix4, Mesh,
  NearestFilter, PlaneGeometry, RedFormat, RGBAFormat, RGFormat, type Material,
} from 'three'
import { Compass } from './compass'
import { broadleaf, composeMatrix, conifer, rock } from './geometry'
import type { WorldUniforms } from './glsl'
import { createScatterMaterials, createTerrainMaterial, createWaterMaterial } from './groundMaterials'
import { chunkRect, chunkVisible, knownDepth, knownDiscs, type ChunkRect, type Disc } from './known'
import { clamp, hash2, lerp } from './random'
import { CELLS, CHUNK, sampleIndex, SAMPLES, STEP, SurfaceSampler, type ChunkSurface } from './surface'
import { territory } from './territory'
import { ClaimedTerrain, isLand, isPassable, terrainFor } from './terrain'
import type { WorldModel } from './types'

/** Beyond this camera distance, half the terrain resolution and simpler trees look the same. */
const COARSE_DISTANCE = 42

interface Chunk {
  surface: ChunkSurface
  /** The part of the claims that shaped it. */
  claims: string
  objects: (Mesh | InstancedMesh)[]
  land: { fine: BufferAttribute; coarse: BufferAttribute } | null
}

const LOOP_WEIGHT = { blocking: 2, attention: 1, housekeeping: 0 } as const
/** Seconds the parchment takes to give way when the world grows. */
const REVEAL_SECONDS = 2.2

/** Land, sea, forests, territory and the edge of the known world. */
export class Ground {
  readonly group = new Group()
  terrain!: ClaimedTerrain
  private readonly uniforms: WorldUniforms
  private readonly chunks = new Map<string, Chunk>()
  private readonly terrainMaterial: Material
  private readonly waterMaterial: Material
  private readonly scatter: { surface: Material; depth: Material }
  private readonly plants = { conifer: conifer(), broadleaf: broadleaf(1), rock: rock() }
  private readonly distantBroadleaf = broadleaf(0)
  private coarse = false
  private readonly water: Mesh
  private readonly compass = new Compass()
  private discs: Disc[] = []
  private explored = new Map<string, Hex>()
  private rect: ChunkRect = { cx0: 0, cz0: 0, cx1: 0, cz1: 0 }
  private known = new Float32Array(0)
  private knownTarget = new Float32Array(0)
  private revealing = false
  private hexSignature = ''

  constructor(uniforms: WorldUniforms) {
    this.uniforms = uniforms
    this.terrainMaterial = createTerrainMaterial(uniforms)
    this.waterMaterial = createWaterMaterial(uniforms)
    this.scatter = createScatterMaterials(uniforms)
    this.water = new Mesh(new PlaneGeometry(1400, 1400).rotateX(-Math.PI / 2), this.waterMaterial)
    this.water.receiveShadow = true
    // Drawn after the land, so that the sea underneath it costs nothing.
    this.water.renderOrder = 1
    this.group.add(this.water, this.compass.mesh)
  }

  /** Returns whether anything that casts a shadow changed. */
  update(model: WorldModel): boolean {
    const cityHexes = model.cities.map((c) => c.hex)
    const terrain = new ClaimedTerrain(terrainFor(model.seed), cityHexes, model.units.map((u) => u.hex))
    const reseeded = this.terrain !== undefined && this.terrain.natural !== terrain.natural
    if (reseeded) this.explored.clear()
    const landChanged = reseeded || this.terrain?.signature !== terrain.signature
    // Keeping the old object lets callers compare terrain by identity.
    if (landChanged) this.terrain = terrain

    for (const u of model.units) this.explored.set(hexKey(u.hex), u.hex)
    const discs = knownDiscs(cityHexes, [...this.explored.values()])
    const grown = discs.length !== this.discs.length || discs.some((d, i) => d.x !== this.discs[i]!.x || d.z !== this.discs[i]!.z)
    let rebuilt = false
    if (landChanged || grown) {
      this.discs = discs
      const rect = chunkRect(discs)
      const moved = rect.cx0 !== this.rect.cx0 || rect.cz0 !== this.rect.cz0 || rect.cx1 !== this.rect.cx1 || rect.cz1 !== this.rect.cz1
      this.rect = rect
      rebuilt = this.buildChunks(reseeded)
      if (rebuilt || moved) this.uploadRegion()
      this.retarget(reseeded)
      this.compass.settle(discs)
    }
    this.paintHexes(model)
    return rebuilt
  }

  /** Ground height for things standing on it. */
  heightAt(x: number, z: number): number {
    const chunk = this.chunks.get(`${Math.floor(x / CHUNK)},${Math.floor(z / CHUNK)}`)
    if (!chunk) return 0
    const fx = (x - chunk.surface.cx * CHUNK) / STEP
    const fz = (z - chunk.surface.cz * CHUNK) / STEP
    const i = Math.min(CELLS - 1, Math.floor(fx))
    const j = Math.min(CELLS - 1, Math.floor(fz))
    const h = (di: number, dj: number): number => chunk.surface.heights[sampleIndex(i + di, j + dj)]!
    return Math.max(0, lerp(lerp(h(0, 0), h(1, 0), fx - i), lerp(h(0, 1), h(1, 1), fx - i), fz - j))
  }

  /** Explored ground a unit can be sent to or a city founded on. */
  isOpen(hex: Hex): boolean {
    const { x, z } = hexToWorld(hex)
    return knownDepth(this.discs, x, z) > 0 && isPassable(this.terrain.at(hex))
  }

  /** World rectangle the camera may wander over. */
  bounds(): { x0: number; z0: number; x1: number; z1: number } {
    return {
      x0: Math.min(...this.discs.map((d) => d.x - d.radius)),
      z0: Math.min(...this.discs.map((d) => d.z - d.radius)),
      x1: Math.max(...this.discs.map((d) => d.x + d.radius)),
      z1: Math.max(...this.discs.map((d) => d.z + d.radius)),
    }
  }

  /** Lets the parchment retreat; true while it is still moving. */
  animate(seconds: number, instantly: boolean): boolean {
    if (!this.revealing) return false
    const rate = instantly ? 1 : 1 - Math.exp((-seconds * 4) / REVEAL_SECONDS)
    let furthest = 0
    for (let i = 0; i < this.known.length; i++) {
      const gap = this.knownTarget[i]! - this.known[i]!
      this.known[i]! += gap * rate
      furthest = Math.max(furthest, Math.abs(gap))
    }
    if (furthest < 0.02) {
      this.known.set(this.knownTarget)
      this.revealing = false
    }
    this.uploadKnown()
    return true
  }

  /** The sea is endless because it follows the camera. */
  centerOn(x: number, z: number): void {
    this.water.position.set(x, 0, z)
    this.water.updateMatrixWorld()
  }

  /** Switches the whole map between two levels of detail at once, so that chunks always meet without gaps. */
  setDistance(distance: number): boolean {
    const coarse = distance > COARSE_DISTANCE * (this.coarse ? 0.94 : 1)
    if (coarse === this.coarse) return false
    this.coarse = coarse
    for (const chunk of this.chunks.values()) this.applyDetail(chunk)
    return true
  }

  private applyDetail(chunk: Chunk): void {
    for (const object of chunk.objects) {
      if (object instanceof InstancedMesh) {
        if (object.geometry === this.plants.broadleaf || object.geometry === this.distantBroadleaf) {
          object.geometry = this.coarse ? this.distantBroadleaf : this.plants.broadleaf
        }
      } else if (chunk.land) object.geometry.setIndex(this.coarse ? chunk.land.coarse : chunk.land.fine)
    }
  }

  dispose(): void {
    this.distantBroadleaf.dispose()
    this.compass.dispose()
    for (const chunk of this.chunks.values()) this.disposeChunk(chunk)
    this.chunks.clear()
    for (const geometry of Object.values(this.plants)) geometry.dispose()
    this.water.geometry.dispose()
    for (const m of [this.terrainMaterial, this.waterMaterial, this.scatter.surface, this.scatter.depth]) m.dispose()
    for (const name of ['uRegion', 'uKnown', 'uHexes'] as const) this.uniforms[name].value?.dispose()
  }

  private disposeChunk(chunk: Chunk): void {
    for (const object of chunk.objects) {
      this.group.remove(object)
      if (object instanceof InstancedMesh) object.dispose()
      else object.geometry.dispose()
    }
  }

  private buildChunks(all: boolean): boolean {
    let changed = false
    const sampler = new SurfaceSampler(this.terrain)
    const { cx0, cz0, cx1, cz1 } = this.rect
    const wanted = new Set<string>()
    for (let cz = cz0; cz < cz1; cz++) {
      for (let cx = cx0; cx < cx1; cx++) {
        if (!chunkVisible(this.discs, cx, cz)) continue
        const key = `${cx},${cz}`
        wanted.add(key)
        const claims = this.claimsNear(cx, cz)
        const old = this.chunks.get(key)
        if (old && !all && old.claims === claims) continue
        if (old) this.disposeChunk(old)
        const surface = sampler.chunk(cx, cz)
        const land = this.landMesh(surface)
        const objects = [...(land ? [land.mesh] : []), ...this.plant(surface)]
        for (const o of objects) this.group.add(o)
        const chunk: Chunk = { surface, claims, objects, land }
        this.applyDetail(chunk)
        this.chunks.set(key, chunk)
        changed = true
      }
    }
    for (const [key, chunk] of this.chunks) {
      if (wanted.has(key)) continue
      this.disposeChunk(chunk)
      this.chunks.delete(key)
      changed = true
    }
    return changed
  }

  private claimsNear(cx: number, cz: number): string {
    const margin = 4
    const out: string[] = []
    for (const [key, t] of this.terrain.claimed) {
      const [q, r] = key.split(',').map(Number)
      const { x, z } = hexToWorld({ q: q!, r: r! })
      if (x > cx * CHUNK - margin && x < (cx + 1) * CHUNK + margin && z > cz * CHUNK - margin && z < (cz + 1) * CHUNK + margin) {
        out.push(`${key}:${t.relief}`)
      }
    }
    return out.sort().join(' ')
  }

  private landMesh(s: ChunkSurface): { mesh: Mesh; fine: BufferAttribute; coarse: BufferAttribute } | null {
    const side = CELLS + 1
    const positions = new Float32Array(side * side * 3)
    const normals = new Float32Array(side * side * 3)
    const biomes = new Uint8Array(side * side * 4)
    for (let j = 0; j < side; j++) {
      for (let i = 0; i < side; i++) {
        const v = j * side + i
        const at = sampleIndex(i, j)
        positions.set([s.cx * CHUNK + i * STEP, s.heights[at]!, s.cz * CHUNK + j * STEP], v * 3)
        const dx = (s.heights[at + 1]! - s.heights[at - 1]!) / (2 * STEP)
        const dz = (s.heights[at + SAMPLES]! - s.heights[at - SAMPLES]!) / (2 * STEP)
        const length = Math.hypot(dx, 1, dz)
        normals.set([-dx / length, 1 / length, -dz / length], v * 3)
        biomes.set(s.weights.subarray(at * 4, at * 4 + 4), v * 4)
      }
    }
    const height = (v: number): number => positions[v * 3 + 1]!
    const triangulate = (step: number): BufferAttribute => {
      const index: number[] = []
      for (let j = 0; j < CELLS; j += step) {
        for (let i = 0; i < CELLS; i += step) {
          const a = j * side + i
          const b = a + step
          const c = a + side * step
          const d = c + step
          // The sea is opaque, so what lies under it is never drawn.
          if (Math.max(height(a), height(b), height(c), height(d)) < -0.02) continue
          // Split along the flatter diagonal to keep ridges crisp.
          if (Math.abs(height(a) - height(d)) < Math.abs(height(b) - height(c))) index.push(a, c, d, a, d, b)
          else index.push(a, c, b, b, c, d)
        }
      }
      return new BufferAttribute(new Uint16Array(index), 1)
    }
    const fine = triangulate(1)
    if (!fine.count) return null
    const coarse = triangulate(2)
    const geometry = new BufferGeometry()
    geometry.setAttribute('position', new BufferAttribute(positions, 3))
    geometry.setAttribute('normal', new BufferAttribute(normals, 3))
    geometry.setAttribute('aBiome', new BufferAttribute(biomes, 4, true))
    geometry.setIndex(fine)
    geometry.computeBoundingSphere()
    const mesh = new Mesh(geometry, this.terrainMaterial)
    mesh.castShadow = mesh.receiveShadow = true
    mesh.matrixAutoUpdate = false
    return { mesh, fine, coarse }
  }

  private plant(s: ChunkSurface): InstancedMesh[] {
    const seed = this.terrain.natural.seed
    const lots: Record<keyof typeof this.plants, { matrix: Matrix4; color: Color }[]> = { conifer: [], broadleaf: [], rock: [] }
    const sample = (x: number, z: number): { height: number; bank: number } => {
      const at = sampleIndex(Math.round((x - s.cx * CHUNK) / STEP), Math.round((z - s.cz * CHUNK) / STEP))
      return { height: s.heights[at]!, bank: s.river[at]! }
    }
    const middle = { x: (s.cx + 0.5) * CHUNK, z: (s.cz + 0.5) * CHUNK }
    for (const hex of hexSpiral(worldToHex(middle.x, middle.z), 9)) {
      const center = hexToWorld(hex)
      if (Math.floor(center.x / CHUNK) !== s.cx && Math.floor((center.x + 0.9) / CHUNK) !== s.cx && Math.floor((center.x - 0.9) / CHUNK) !== s.cx) continue
      const t = this.terrain.at(hex)
      if (!isLand(t)) continue
      const dense = t.forest
      const tries = dense ? 38 : t.relief === 'mountain' ? 9 : t.relief === 'hills' ? 8 : 5
      for (let k = 0; k < tries; k++) {
        const roll = (salt: number): number => hash2(hex.q * 64 + k, hex.r, seed + salt)
        const angle = k * 2.39996 + roll(20) * 0.7
        const radius = Math.sqrt((k + 0.6) / tries) * 0.93
        const x = center.x + Math.cos(angle) * radius
        const z = center.z + Math.sin(angle) * radius
        if (Math.floor(x / CHUNK) !== s.cx || Math.floor(z / CHUNK) !== s.cz) continue
        // A clearing in the middle keeps whoever stands there visible.
        if (radius < 0.4 && t.relief !== 'mountain') continue
        const { height, bank } = sample(x, z)
        if (height < 0.075 || bank < 0.06) continue
        const y = this.sampleHeight(s, x, z)
        const warm = roll(21)
        const add = (kind: keyof typeof lots, scale: number, color: Color): void => {
          lots[kind].push({ matrix: composeMatrix(new Matrix4(), x, y, z, scale, roll(22) * 6.28), color })
        }
        if (dense) {
          const pines = t.relief === 'hills' || hash2(hex.q >> 1, hex.r >> 1, seed + 23) < 0.45
          const scale = 0.72 + roll(24) * 0.62
          if (pines ? roll(25) < 0.86 : roll(25) < 0.12) add('conifer', scale * 1.12, new Color().setHSL(0.31 + warm * 0.05, 0.28, 0.24 + roll(26) * 0.08))
          else add('broadleaf', scale, new Color().setHSL(0.215 + warm * 0.09, 0.46, 0.2 + roll(26) * 0.09))
        } else if (t.relief === 'mountain') {
          if (height < 0.75 && roll(27) < 0.6) add('conifer', 0.7 + roll(24) * 0.4, new Color().setHSL(0.33, 0.24, 0.24))
          else if (height < 0.9 && roll(27) < 0.8) add('rock', 0.8 + warm, new Color('#a08e7c'))
        } else if (roll(27) < (t.relief === 'hills' ? 0.5 : 0.16)) {
          add('rock', 0.35 + warm * 0.65, new Color(t.ground === 'desert' ? '#c49f74' : '#a89a86'))
        } else if (t.ground === 'grass' && roll(28) < 0.34) {
          add('broadleaf', 0.6 + warm * 0.5, new Color().setHSL(0.215 + warm * 0.08, 0.44, 0.24))
        }
      }
    }
    return (Object.keys(lots) as (keyof typeof lots)[])
      .filter((kind) => lots[kind].length)
      .map((kind) => {
        const lot = lots[kind]
        const mesh = new InstancedMesh(this.plants[kind], this.scatter.surface, lot.length)
        lot.forEach(({ matrix, color }, i) => {
          mesh.setMatrixAt(i, matrix)
          mesh.setColorAt(i, color)
        })
        mesh.customDepthMaterial = this.scatter.depth
        mesh.castShadow = kind !== 'rock'
        mesh.receiveShadow = true
        mesh.matrixAutoUpdate = false
        mesh.computeBoundingSphere()
        return mesh
      })
  }

  private sampleHeight(s: ChunkSurface, x: number, z: number): number {
    const fx = (x - s.cx * CHUNK) / STEP
    const fz = (z - s.cz * CHUNK) / STEP
    const i = Math.floor(fx)
    const j = Math.floor(fz)
    const h = (di: number, dj: number): number => s.heights[sampleIndex(i + di, j + dj)]!
    return lerp(lerp(h(0, 0), h(1, 0), fx - i), lerp(h(0, 1), h(1, 1), fx - i), fz - j)
  }

  private uploadRegion(): void {
    const { cx0, cz0, cx1, cz1 } = this.rect
    const width = (cx1 - cx0) * CELLS + 1
    const height = (cz1 - cz0) * CELLS + 1
    const half = DataUtils.toHalfFloat
    const data = new Uint16Array(width * height * 2)
    const sea = half(-0.9)
    const dry = half(2)
    for (let i = 0; i < data.length; i += 2) {
      data[i] = sea
      data[i + 1] = dry
    }
    for (const { surface: s } of this.chunks.values()) {
      const left = (s.cx - cx0) * CELLS
      const top = (s.cz - cz0) * CELLS
      for (let j = 0; j <= CELLS; j++) {
        for (let i = 0; i <= CELLS; i++) {
          const at = sampleIndex(i, j)
          const to = ((top + j) * width + left + i) * 2
          data[to] = half(s.heights[at]!)
          data[to + 1] = half(s.river[at]!)
        }
      }
    }
    const texture = new DataTexture(data, width, height, RGFormat, HalfFloatType)
    texture.magFilter = texture.minFilter = LinearFilter
    texture.needsUpdate = true
    this.uniforms.uRegion.value?.dispose()
    this.uniforms.uRegion.value = texture
  }

  /** Points the known-depth grid at the new discs, carrying over what is on screen so that it can animate. */
  private retarget(fresh: boolean): void {
    const { cx0, cz0, cx1, cz1 } = this.rect
    const origin = this.uniforms.uOrigin.value
    const width = (cx1 - cx0) * CHUNK + 1
    const height = (cz1 - cz0) * CHUNK + 1
    const old = this.uniforms.uKnown.value
    const oldWidth = old?.image.width ?? 0
    const oldHeight = old?.image.height ?? 0
    const shiftX = cx0 * CHUNK - origin.x
    const shiftZ = cz0 * CHUNK - origin.y
    const known = new Float32Array(width * height)
    const target = new Float32Array(width * height)
    for (let j = 0; j < height; j++) {
      for (let i = 0; i < width; i++) {
        const goal = clamp(knownDepth(this.discs, cx0 * CHUNK + i, cz0 * CHUNK + j), -24, 8)
        target[j * width + i] = goal
        const x = clamp(i + shiftX, 0, oldWidth - 1)
        const z = clamp(j + shiftZ, 0, oldHeight - 1)
        const before = old && !fresh ? this.known[z * oldWidth + x]! - Math.hypot(i + shiftX - x, j + shiftZ - z) : goal
        known[j * width + i] = before
      }
    }
    this.known = known
    this.knownTarget = target
    this.revealing = old !== null && !fresh
    origin.set(cx0 * CHUNK, cz0 * CHUNK)
    if (oldWidth !== width || oldHeight !== height) {
      old?.dispose()
      const texture = new DataTexture(new Uint16Array(width * height), width, height, RedFormat, HalfFloatType)
      texture.magFilter = texture.minFilter = LinearFilter
      // Single-channel half floats are two bytes; rows are not padded to four.
      texture.unpackAlignment = 2
      this.uniforms.uKnown.value = texture
    }
    this.uploadKnown()
  }

  private uploadKnown(): void {
    const texture = this.uniforms.uKnown.value!
    const data = texture.image.data as unknown as Uint16Array
    for (let i = 0; i < data.length; i++) data[i] = DataUtils.toHalfFloat(this.known[i]!)
    texture.needsUpdate = true
  }

  private paintHexes(model: WorldModel): void {
    const signature = JSON.stringify([
      this.rect, this.terrain.signature, model.seed,
      model.cities.map((c) => [c.id, c.hex, c.color, c.size, c.loop?.weight]),
      model.units.filter((u) => u.loop && u.loop.weight !== 'housekeeping').map((u) => [u.hex, u.loop!.weight]),
    ])
    if (signature === this.hexSignature) return
    this.hexSignature = signature

    const { cx0, cz0, cx1, cz1 } = this.rect
    const col0 = Math.floor((cx0 * CHUNK) / Math.sqrt(3)) - 1
    const row0 = Math.floor((cz0 * CHUNK) / 1.5) - 1
    const cols = Math.ceil((cx1 * CHUNK) / Math.sqrt(3)) + 1 - col0
    const rows = Math.ceil((cz1 * CHUNK) / 1.5) + 1 - row0
    const data = new Uint8Array(cols * rows * 4)
    const cell = (h: Hex): number => {
      const col = h.q + Math.floor(h.r / 2) - col0
      const row = h.r - row0
      return col < 0 || row < 0 || col >= cols || row >= rows ? -1 : (row * cols + col) * 4
    }
    const owners = territory(model.cities)
    for (const { hex, city } of owners.values()) {
      const at = cell(hex)
      if (at < 0) continue
      const c = model.cities[city]!
      data[at] = (city % 254) + 1
      data[at + 1] = ((c.color % 12) + 12) % 12
      const t = this.terrain.at(hex)
      const arable = t.relief === 'flat' && !t.forest && t.ground !== 'desert'
      const roll = hash2(hex.q, hex.r, model.seed + 30)
      if (hexDistance(hex, c.hex) === 0) data[at + 2] = 255
      else if (arable && roll < (hexDistance(hex, c.hex) === 1 ? 0.62 : 0.3)) data[at + 2] = 1 + Math.floor(roll * 250)
    }
    for (const place of [...model.cities, ...model.units]) {
      const at = cell(place.hex)
      if (place.loop && at >= 0) data[at + 3] = Math.max(data[at + 3]!, LOOP_WEIGHT[place.loop.weight])
    }
    const texture = new DataTexture(data, cols, rows, RGBAFormat)
    texture.magFilter = texture.minFilter = NearestFilter
    texture.needsUpdate = true
    this.uniforms.uHexes.value?.dispose()
    this.uniforms.uHexes.value = texture
    this.uniforms.uHexOrigin.value.set(col0, row0)
  }
}
