import { hexEquals, hexToWorld } from '@shared/hex'
import type { EngineId, Hex, UnitStatus } from '@shared/types'
import { Color, DynamicDrawUsage, Group, InstancedBufferAttribute, InstancedMesh, Matrix4, type BufferGeometry, type Material } from 'three'
import { createFigureMaterials, POSE, type ToolMotion } from './figureMaterial'
import { ENGINES, escortFigure, FIGURES } from './figures'
import { composeMatrix } from './geometry'
import type { WorldUniforms } from './glsl'
import type { Ground } from './ground'
import { bannerColor, ENGINE_COLORS } from './palette'
import { hashString, lerp } from './random'
import { standingPlaces } from './standing'
import { findPath } from './terrain'
import type { WorldModel, WorldUnit } from './types'

export const FIGURE_SCALE = 0.98
export const FIGURE_HEIGHT = 1.1 * FIGURE_SCALE
const ESCORT_SCALE = 0.92
/** World units per second along a path; long marches are sped up to finish within `MAX_MARCH`. */
const MARCH_SPEED = 3.4
const MAX_MARCH = 2.4

export interface Piece {
  unit: WorldUnit
  x: number
  y: number
  z: number
  scale: number
  /** Rotation about the vertical; 0 faces the viewer. */
  turn: number
  rest: number
  phase: number
  march?: { points: { x: number; z: number }[]; lengths: number[]; total: number; seconds: number; elapsed: number }
}

const TOOL_MOTION: Record<EngineId, ToolMotion> = { claude: 'tap', codex: 'swing', sim: 'turn' }

const COLOR_LEFT: Record<UnitStatus, number> = { dormant: 0.12, starting: 0.6, idle: 1, working: 1, waiting: 1, failed: 0.42 }
const LEAN: Record<UnitStatus, number> = { dormant: 0.1, starting: 0, idle: 0, working: 0, waiting: 0, failed: 0.42 }

/** Degrees around the base, front first, where the viewer sees escorts best. */
const ESCORT_ANGLES = [128, 52, 165, 15, 90, 200, -20, 235]
const ESCORT_COLOR = { working: 1, done: 0.55, failed: 0.1, stopped: 0.1 } as const

/** One instanced figure: a geometry, its pose attributes, and room to grow. */
class Troop {
  mesh: InstancedMesh
  private readonly geometry: BufferGeometry
  private readonly materials: { surface: Material; depth: Material }
  private pose!: InstancedBufferAttribute
  private cloth!: InstancedBufferAttribute
  private readonly parent: Group

  constructor(parent: Group, geometry: BufferGeometry, uniforms: WorldUniforms, motion: ToolMotion) {
    this.parent = parent
    this.geometry = geometry
    this.materials = createFigureMaterials(uniforms, motion)
    this.mesh = this.allocate(16)
  }

  private allocate(capacity: number): InstancedMesh {
    this.pose = new InstancedBufferAttribute(new Float32Array(capacity * 4), 4)
    this.cloth = new InstancedBufferAttribute(new Float32Array(capacity * 3), 3)
    this.geometry.setAttribute('aPose', this.pose)
    this.geometry.setAttribute('aCloth', this.cloth)
    const mesh = new InstancedMesh(this.geometry, this.materials.surface, capacity)
    mesh.instanceMatrix.setUsage(DynamicDrawUsage)
    mesh.customDepthMaterial = this.materials.depth
    mesh.castShadow = mesh.receiveShadow = true
    mesh.frustumCulled = false
    mesh.count = 0
    this.parent.add(mesh)
    return mesh
  }

  reserve(count: number): void {
    if (count <= this.mesh.instanceMatrix.count) return
    this.parent.remove(this.mesh)
    this.mesh.dispose()
    this.geometry.dispose() // Its GPU buffers are rebuilt with the larger attributes.
    this.mesh = this.allocate(Math.ceil(count * 1.5))
  }

  set(i: number, matrix: Matrix4, pose: [number, number, number, number], cloth: Color): void {
    this.mesh.setMatrixAt(i, matrix)
    this.pose.setXYZW(i, ...pose)
    this.cloth.setXYZ(i, cloth.r, cloth.g, cloth.b)
  }

  commit(count: number): void {
    this.mesh.count = count
    this.mesh.visible = count > 0
    this.mesh.instanceMatrix.needsUpdate = true
    this.pose.needsUpdate = true
    this.cloth.needsUpdate = true
  }

  dispose(): void {
    this.mesh.dispose()
    this.geometry.dispose()
    this.materials.surface.dispose()
    this.materials.depth.dispose()
  }
}

/** All units and their escorts. */
export class Pieces {
  readonly group = new Group()
  readonly byId = new Map<string, Piece>()
  private readonly troops: Record<EngineId, Troop>
  private readonly escorts: Troop
  private readonly ground: Ground

  constructor(uniforms: WorldUniforms, ground: Ground) {
    this.ground = ground
    this.troops = Object.fromEntries(
      ENGINES.map((e) => [e, new Troop(this.group, FIGURES[e](), uniforms, TOOL_MOTION[e])]),
    ) as Record<EngineId, Troop>
    this.escorts = new Troop(this.group, escortFigure(), uniforms, 'hop')
  }

  update(model: WorldModel, instantly: boolean): void {
    const places = standingPlaces(model)
    const alive = new Set<string>()
    for (const unit of model.units) {
      alive.add(unit.id)
      const spot = places.get(unit.id)!
      const known = this.byId.get(unit.id)
      if (!known) {
        const phase = (hashString(unit.id) % 1000) / 100
        const rest = ((hashString(unit.id) % 7) - 3) * 0.07
        this.byId.set(unit.id, { unit, ...spot, y: this.ground.heightAt(spot.x, spot.z), turn: rest, rest, phase })
        continue
      }
      const target = known.march?.points.at(-1) ?? known
      if (target.x !== spot.x || target.z !== spot.z) {
        const path = hexEquals(known.unit.hex, unit.hex) ? [] : findPath(this.ground.terrain, known.unit.hex, unit.hex)
        if (instantly) Object.assign(known, { x: spot.x, z: spot.z, march: undefined })
        else this.sendAlong(known, path.slice(1, -1), spot)
      }
      known.unit = unit
      known.scale = spot.scale
      if (!known.march) known.y = this.ground.heightAt(known.x, known.z)
    }
    for (const id of this.byId.keys()) if (!alive.has(id)) this.byId.delete(id)
    this.write()
  }

  private sendAlong(piece: Piece, through: Hex[], end: { x: number; z: number }): void {
    const points = [{ x: piece.x, z: piece.z }, ...through.map((h) => hexToWorld(h)), { x: end.x, z: end.z }]
    const lengths = points.slice(1).map((p, i) => Math.hypot(p.x - points[i]!.x, p.z - points[i]!.z))
    const total = lengths.reduce((a, b) => a + b, 0)
    piece.march = { points, lengths, total, seconds: Math.min(MAX_MARCH, 0.35 + total / MARCH_SPEED), elapsed: 0 }
  }

  /** Advances marches; true while anyone is moving. */
  animate(seconds: number): boolean {
    let moving = false
    for (const piece of this.byId.values()) {
      const m = piece.march
      if (m) {
        moving = true
        m.elapsed += seconds
        const t = Math.min(1, m.elapsed / m.seconds)
        let along = (t < 0.5 ? 2 * t * t : 1 - 2 * (1 - t) * (1 - t)) * m.total
        let leg = 0
        while (leg < m.lengths.length - 1 && along > m.lengths[leg]!) along -= m.lengths[leg++]!
        const a = m.points[leg]!
        const b = m.points[leg + 1]!
        const f = m.lengths[leg]! ? along / m.lengths[leg]! : 1
        piece.x = lerp(a.x, b.x, f)
        piece.z = lerp(a.z, b.z, f)
        piece.y = this.ground.heightAt(piece.x, piece.z)
        piece.turn = turnTowards(piece.turn, Math.atan2(b.x - a.x, b.z - a.z), seconds * 9)
        if (t >= 1) {
          piece.x = m.points.at(-1)!.x
          piece.z = m.points.at(-1)!.z
          piece.march = undefined
        }
      } else if (piece.turn !== piece.rest) {
        moving = true
        piece.turn = turnTowards(piece.turn, piece.rest, seconds * 5)
      }
    }
    if (moving) this.write()
    return moving
  }

  private write(): void {
    const matrix = new Matrix4()
    const cloth = new Color()
    const counts: Record<EngineId, number> = { claude: 0, codex: 0, sim: 0 }
    const pieces = [...this.byId.values()]
    for (const e of ENGINES) this.troops[e].reserve(pieces.filter((p) => p.unit.engine === e).length)
    const retinues = pieces.map((p) => retinue(p.unit))
    this.escorts.reserve(retinues.reduce((n, r) => n + r.length, 0))

    let e = 0
    pieces.forEach((p, k) => {
      const { status, engine } = p.unit
      const pose = status === 'working' || status === 'starting' ? POSE.working : status === 'idle' ? POSE.idle : POSE.still
      composeMatrix(matrix, p.x, p.y + 0.012, p.z, p.scale * FIGURE_SCALE, p.turn)
      this.troops[engine].set(counts[engine]++, matrix, [pose, p.phase, LEAN[status], COLOR_LEFT[status]], cloth.set(bannerColor(p.unit.color)))
      retinues[k]!.forEach((escort, i) => {
        const angle = (ESCORT_ANGLES[i]! * Math.PI) / 180
        const x = p.x + Math.cos(angle) * 0.55 * p.scale
        const z = p.z + Math.sin(angle) * 0.55 * p.scale
        composeMatrix(matrix, x, this.ground.heightAt(x, z) + 0.01, z, p.scale * ESCORT_SCALE, 0)
        const color = ESCORT_COLOR[escort.status]
        this.escorts.set(e++, matrix, [escort.status === 'working' ? POSE.working : POSE.still, p.phase + i * 0.31, 0, color], cloth.set(ENGINE_COLORS[engine]))
      })
    })
    for (const engine of ENGINES) this.troops[engine].commit(counts[engine])
    this.escorts.commit(e)
  }

  dispose(): void {
    for (const t of [...Object.values(this.troops), this.escorts]) t.dispose()
  }
}

/** Escorts worth showing: whoever is working, and the rest only while their unit is still busy. */
function retinue(unit: WorldUnit): WorldUnit['escorts'] {
  const busy = unit.status === 'working' || unit.status === 'waiting'
  return unit.escorts
    .filter((e) => e.status === 'working' || busy)
    .sort((a, b) => Number(b.status === 'working') - Number(a.status === 'working'))
    .slice(0, ESCORT_ANGLES.length)
}

function turnTowards(from: number, to: number, step: number): number {
  let gap = (to - from) % (Math.PI * 2)
  if (gap > Math.PI) gap -= Math.PI * 2
  if (gap < -Math.PI) gap += Math.PI * 2
  return Math.abs(gap) <= step ? to : from + Math.sign(gap) * step
}
