import {
  BufferAttribute, BufferGeometry, Color, ConeGeometry, CylinderGeometry, IcosahedronGeometry, Matrix4, Vector3,
} from 'three'
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js'

/** Small vocabulary for modelling with code: position, paint, tag, merge. */

export interface Placement {
  x?: number
  y?: number
  z?: number
  rx?: number
  ry?: number
  rz?: number
  sx?: number
  sy?: number
  sz?: number
}

export function place<T extends BufferGeometry>(geometry: T, p: Placement): T {
  if (p.sx !== undefined || p.sy !== undefined || p.sz !== undefined) geometry.scale(p.sx ?? 1, p.sy ?? 1, p.sz ?? 1)
  if (p.rx) geometry.rotateX(p.rx)
  if (p.rz) geometry.rotateZ(p.rz)
  if (p.ry) geometry.rotateY(p.ry)
  geometry.translate(p.x ?? 0, p.y ?? 0, p.z ?? 0)
  return geometry
}

/**
 * Prepares a part for merging: flat vertex color, darkened towards `y = 0` by `ground` for a hint of
 * ambient occlusion, and up to three shader marks.
 */
export function part(
  geometry: BufferGeometry,
  color: string | Color,
  options: { ground?: number; height?: number; marks?: [number, number, number] } = {},
): BufferGeometry {
  const g = geometry.index ? geometry.toNonIndexed() : geometry
  if (g !== geometry) geometry.dispose()
  for (const name of Object.keys(g.attributes)) if (name !== 'position' && name !== 'normal') g.deleteAttribute(name)
  const c = new Color(color)
  const count = g.getAttribute('position').count
  const colors = new Float32Array(count * 3)
  const marks = new Float32Array(count * 3)
  const y = g.getAttribute('position')
  for (let i = 0; i < count; i++) {
    const shade = options.ground ? 1 - options.ground * Math.max(0, 1 - y.getY(i) / (options.height ?? 0.3)) : 1
    colors.set([c.r * shade, c.g * shade, c.b * shade], i * 3)
    if (options.marks) marks.set(options.marks, i * 3)
  }
  g.setAttribute('color', new BufferAttribute(colors, 3))
  g.setAttribute('aMark', new BufferAttribute(marks, 3))
  return g
}

export function merge(parts: BufferGeometry[]): BufferGeometry {
  const merged = mergeGeometries(parts)
  for (const p of parts) p.dispose()
  return merged
}

export function conifer(): BufferGeometry {
  const tier = (radius: number, height: number, y: number, color: string): BufferGeometry =>
    part(place(new ConeGeometry(radius, height, 7, 1, true), { y: y + height / 2 }), color)
  return merge([tier(0.115, 0.2, 0.03, '#8fa08a'), tier(0.09, 0.18, 0.14, '#b9c8ae'), tier(0.06, 0.16, 0.25, '#f2ffe2')])
}

/** `detail` 0 is for trees a few pixels high. */
export function broadleaf(detail: 0 | 1): BufferGeometry {
  const crown = new IcosahedronGeometry(detail ? 0.115 : 0.13, detail)
  const p = crown.getAttribute('position')
  const v = new Vector3()
  for (let i = 0; i < p.count; i++) {
    v.fromBufferAttribute(p, i)
    const lump = 1 + 0.09 * Math.sin(v.x * 38 + 1) * Math.cos(v.z * 33) + 0.05 * Math.sin(v.y * 40)
    p.setXYZ(i, v.x * lump, v.y * 0.95 * lump, v.z * lump)
  }
  // Radial normals keep the crown soft instead of faceted.
  const normals = crown.getAttribute('normal')
  for (let i = 0; i < p.count; i++) {
    v.fromBufferAttribute(p, i).normalize()
    normals.setXYZ(i, v.x, v.y, v.z)
  }
  const leaves = part(place(crown, { y: 0.17 }), '#ffffff', { ground: 0.62, height: 0.25 })
  if (!detail) return leaves
  return merge([
    leaves,
    part(place(new CylinderGeometry(0.014, 0.02, 0.1, 5, 1, true), { y: 0.05 }), '#6b5136'),
  ])
}

export function rock(): BufferGeometry {
  return part(place(new IcosahedronGeometry(0.07, 0), { sy: 0.7, y: 0.02 }), '#ffffff', { ground: 0.35, height: 0.06 })
}

const scratch = new Matrix4()

export function composeMatrix(out: Matrix4, x: number, y: number, z: number, scale: number, turn: number): Matrix4 {
  out.makeRotationY(turn)
  scratch.makeScale(scale, scale, scale)
  return out.multiply(scratch).setPosition(x, y, z)
}
