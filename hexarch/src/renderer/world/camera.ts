import { MathUtils, PerspectiveCamera, Vector3 } from 'three'
import { clamp, lerp } from './random'
import type { WorldCanvasProps } from './types'

export const NEAREST = 6.5
export const FARTHEST = 95
/** A lone hamlet is still shown with some country around it. */
const CLOSEST_FRAME = 16
const FOV = 32

export type Insets = WorldCanvasProps['insets']
export interface GroundPoint {
  x: number
  z: number
}
interface View extends GroundPoint {
  distance: number
}

interface Flight {
  from: View
  to: View
  seconds: number
  elapsed: number
  /** Extra height in the middle of a long flight. */
  arc: number
}

/**
 * A camera that always looks north and tilts with its height: low and scenic up close, steep like a map
 * from afar. All positions are where it looks on the ground plane.
 */
export class MapCamera {
  readonly three = new PerspectiveCamera(FOV, 1, 0.5, 700)
  readonly view: View = { x: 0, z: 0, distance: 24 }
  insets: Insets = { top: 0, right: 0, bottom: 0, left: 0 }
  bounds = { x0: -20, z0: -20, x1: 20, z1: 20 }
  width = 1
  height = 1
  private flight?: Flight
  /** Where a wheel zoom is heading, and the pixel that must stay put. */
  private zoom?: { distance: number; x: number; y: number }

  constructor() {
    this.apply()
  }

  resize(width: number, height: number): void {
    this.width = Math.max(1, width)
    this.height = Math.max(1, height)
    this.three.aspect = this.width / this.height
    this.three.updateProjectionMatrix()
    this.apply()
  }

  /** World units per CSS pixel where the camera looks. */
  get pixel(): number {
    return (2 * this.view.distance * Math.tan(MathUtils.degToRad(FOV / 2))) / this.height
  }

  get moving(): boolean {
    return this.flight !== undefined || this.zoom !== undefined
  }

  private static pitch(distance: number): number {
    const t = clamp(Math.log(distance / NEAREST) / Math.log(FARTHEST / NEAREST), 0, 1)
    return MathUtils.degToRad(lerp(36, 64, t ** 0.85))
  }

  /** The ground under a pixel, relative to the point looked at. Rays that miss the ground stop at the haze. */
  private offsetAt(px: number, py: number, distance: number): GroundPoint {
    const pitch = MapCamera.pitch(distance)
    const tan = Math.tan(MathUtils.degToRad(FOV / 2))
    const sx = ((2 * px) / this.width - 1) * tan * (this.width / this.height)
    const sy = (1 - (2 * py) / this.height) * tan
    // View ray, with forward = (0, -sin, -cos) and up = (0, cos, -sin).
    const dy = Math.min(-0.04, -Math.sin(pitch) + sy * Math.cos(pitch))
    const dz = -Math.cos(pitch) - sy * Math.sin(pitch)
    const t = (Math.sin(pitch) * distance) / -dy
    return { x: sx * t, z: Math.cos(pitch) * distance + dz * t }
  }

  groundAt(px: number, py: number): GroundPoint {
    const o = this.offsetAt(px, py, this.view.distance)
    return { x: this.view.x + o.x, z: this.view.z + o.z }
  }

  /** Pixel position of a world point; `behind` when the camera has passed it. */
  project(x: number, y: number, z: number): { x: number; y: number; behind: boolean } {
    const v = scratch.set(x, y, z).applyMatrix4(this.three.matrixWorldInverse)
    const behind = v.z > -0.1
    v.applyMatrix4(this.three.projectionMatrix)
    return { x: ((v.x + 1) / 2) * this.width, y: ((1 - v.y) / 2) * this.height, behind }
  }

  /** The visible patch of ground, for the minimap. */
  footprint(): GroundPoint[] {
    return [[0, 0], [this.width, 0], [this.width, this.height], [0, this.height]].map(([x, y]) => this.groundAt(x!, y!))
  }

  panBy(dx: number, dz: number): void {
    this.interrupt()
    this.view.x += dx
    this.view.z += dz
    this.apply()
  }

  /** Moves the ground point `held` back under a pixel: dragging the map. */
  dragTo(held: GroundPoint, px: number, py: number): void {
    this.interrupt()
    const now = this.groundAt(px, py)
    this.view.x += held.x - now.x
    this.view.z += held.z - now.z
    this.apply()
  }

  zoomBy(factor: number, px = this.center().x, py = this.center().y, instantly = false): void {
    this.flight = undefined
    const from = this.zoom?.distance ?? this.view.distance
    this.zoom = { distance: clamp(from / factor, NEAREST, FARTHEST), x: px, y: py }
    if (instantly) this.stepZoom(1)
  }

  flyTo(point: GroundPoint, distance: number, instantly: boolean): void {
    this.zoom = undefined
    const { x, y } = this.center()
    const offset = this.offsetAt(x, y, distance)
    const to = { x: point.x - offset.x, z: point.z - offset.z, distance }
    if (instantly) {
      Object.assign(this.view, to)
      this.flight = undefined
      this.apply()
      return
    }
    const from = { ...this.view }
    const travel = Math.hypot(to.x - from.x, to.z - from.z)
    const scale = Math.max(from.distance, to.distance)
    const seconds = clamp(0.45 + (travel / scale) * 0.35 + Math.abs(Math.log(to.distance / from.distance)) * 0.2, 0.45, 1.5)
    this.flight = { from, to, seconds, elapsed: 0, arc: clamp(travel / scale - 1.2, 0, 1.2) * 0.45 }
  }

  /** Fits points inside what the HUD leaves free. */
  frame(points: GroundPoint[], instantly: boolean): void {
    if (!points.length) return
    const xs = points.map((p) => p.x)
    const zs = points.map((p) => p.z)
    const middle = { x: (Math.min(...xs) + Math.max(...xs)) / 2, z: (Math.min(...zs) + Math.max(...zs)) / 2 }
    const { x: cx, y: cy } = this.center()
    const free = this.free()
    const margin = Math.min(70, free.width * 0.1, free.height * 0.14)
    let distance = CLOSEST_FRAME
    for (; distance < FARTHEST; distance *= 1.05) {
      const at = this.offsetAt(cx, cy, distance)
      const corner = (px: number, py: number): GroundPoint => {
        const o = this.offsetAt(px, py, distance)
        return { x: middle.x + o.x - at.x, z: middle.z + o.z - at.z }
      }
      const a = corner(free.left + margin, free.top + margin * 1.6)
      const b = corner(free.left + free.width - margin, free.top + margin * 1.6)
      const c = corner(free.left + free.width - margin, free.top + free.height - margin)
      const d = corner(free.left + margin, free.top + free.height - margin)
      const fits = points.every((p) => {
        if (p.z < a.z || p.z > c.z) return false
        const t = (p.z - a.z) / (c.z - a.z)
        return p.x >= lerp(a.x, d.x, t) && p.x <= lerp(b.x, c.x, t)
      })
      if (fits) break
    }
    this.flyTo(middle, Math.min(distance, FARTHEST), instantly)
  }

  /** Any hand on the controls takes over from whatever the camera was doing. */
  interrupt(): void {
    this.flight = undefined
    this.zoom = undefined
  }

  /** Returns whether the camera moved. */
  animate(seconds: number): boolean {
    if (this.flight) {
      const f = this.flight
      f.elapsed += seconds
      const t = clamp(f.elapsed / f.seconds, 0, 1)
      const e = t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2
      this.view.x = lerp(f.from.x, f.to.x, e)
      this.view.z = lerp(f.from.z, f.to.z, e)
      const lift = 1 + f.arc * Math.sin(Math.PI * e)
      this.view.distance = Math.min(FARTHEST, f.from.distance * (f.to.distance / f.from.distance) ** e * lift)
      if (t >= 1) this.flight = undefined
      this.apply()
      return true
    }
    if (this.zoom) {
      this.stepZoom(1 - Math.exp(-seconds * 13))
      return true
    }
    return false
  }

  private stepZoom(rate: number): void {
    const z = this.zoom!
    const held = this.groundAt(z.x, z.y)
    const gap = Math.log(z.distance / this.view.distance)
    if (Math.abs(gap) < 0.002 || rate === 1) {
      this.view.distance = z.distance
      this.zoom = undefined
    } else this.view.distance *= Math.exp(gap * rate)
    const now = this.groundAt(z.x, z.y)
    this.view.x += held.x - now.x
    this.view.z += held.z - now.z
    this.apply()
  }

  free(): { left: number; top: number; width: number; height: number } {
    const { left, top, right, bottom } = this.insets
    return { left, top, width: Math.max(80, this.width - left - right), height: Math.max(80, this.height - top - bottom) }
  }

  private center(): { x: number; y: number } {
    const f = this.free()
    return { x: f.left + f.width / 2, y: f.top + f.height / 2 }
  }

  private apply(): void {
    const v = this.view
    v.x = clamp(v.x, this.bounds.x0, this.bounds.x1)
    v.z = clamp(v.z, this.bounds.z0, this.bounds.z1 + 4)
    const pitch = MapCamera.pitch(v.distance)
    this.three.position.set(v.x, Math.sin(pitch) * v.distance, v.z + Math.cos(pitch) * v.distance)
    this.three.rotation.set(-pitch, 0, 0)
    this.three.near = v.distance * 0.12
    this.three.far = v.distance * 9 + 60
    this.three.updateProjectionMatrix()
    this.three.updateMatrixWorld()
  }
}

const scratch = new Vector3()
