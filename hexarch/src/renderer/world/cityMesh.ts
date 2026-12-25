import {
  BoxGeometry, BufferAttribute, BufferGeometry, Color, ConeGeometry, CylinderGeometry, DoubleSide, Mesh, MeshLambertMaterial, SphereGeometry,
} from 'three'
import { merge, part, place } from './geometry'
import { bindUniforms, inject, type WorldUniforms } from './glsl'
import { bannerColor } from './palette'
import { hashString, mulberry32 } from './random'
import type { WorldCity } from './types'

/**
 * One architecture for every city: cream plaster, terracotta gables, slate-blue civic spires and the
 * banner color on whatever flies or faces the visitor. Size adds buildings, then a wall, then a dome.
 */

const WALLS = ['#f1e4c8', '#e9d6b2', '#f5ecd8', '#dfc9a2']
const ROOFS = ['#b8583a', '#c76a43', '#a44d36', '#cc7a4e']
const STONE = '#cdbf9f'
const GOLD = '#e0b24c'
/** Marks: x waves (banners), y is a window that can be lit, z is unused. */
const WINDOW: [number, number, number] = [0, 1, 0]
const FLAG: [number, number, number] = [1, 0, 0]

interface Plan {
  houses: number
  radius: number
  tall: number
  wall: boolean
}

const PLANS: Record<WorldCity['size'], Plan> = {
  1: { houses: 6, radius: 0.5, tall: 0, wall: false },
  2: { houses: 13, radius: 0.62, tall: 0.15, wall: false },
  3: { houses: 20, radius: 0.62, tall: 0.35, wall: true },
  4: { houses: 30, radius: 0.68, tall: 0.6, wall: true },
}

export class CityMesh {
  readonly mesh: Mesh<BufferGeometry, MeshLambertMaterial>
  readonly signature: string
  /** Where smoke rises from, relative to the city. */
  readonly chimneys: { x: number; y: number; z: number }[] = []
  /** Top of the tallest building, for the label. */
  readonly height: number
  private readonly bustle = { value: 0 }

  constructor(city: WorldCity, uniforms: WorldUniforms) {
    this.signature = CityMesh.signatureOf(city)
    const random = mulberry32(hashString(city.id))
    const parts: BufferGeometry[] = []
    this.height = this.build(parts, city, random)

    const material = new MeshLambertMaterial({ vertexColors: true, side: DoubleSide })
    material.onBeforeCompile = (shader) => {
      bindUniforms(shader, { uTime: uniforms.uTime, uBustle: this.bustle })
      shader.vertexShader = inject(
        shader.vertexShader.replace('void main() {', 'uniform float uTime;\nattribute vec3 aMark;\nvarying float vWindow;\nvoid main() {'),
        'begin_vertex',
        /* glsl */ `
        vec3 transformed = position;
        vWindow = aMark.y;
        if (aMark.x > 0.0) {
          float reach = aMark.x - 1.0;
          transformed.z += sin(uTime * 3.4 - reach * 9.0 + position.y * 3.0) * 0.05 * reach * 3.0;
          transformed.y += sin(uTime * 2.1 - reach * 7.0) * 0.02 * reach * 3.0;
        }`,
      )
      shader.fragmentShader = inject(
        shader.fragmentShader.replace('void main() {', 'uniform float uBustle;\nvarying float vWindow;\nvoid main() {'),
        'emissivemap_fragment',
        /* glsl */ `
        if (vWindow > 0.5) totalEmissiveRadiance += vec3(1.0, 0.52, 0.12) * uBustle * 1.5;`,
      )
    }
    // Uniforms differ per city, the program does not.
    material.customProgramCacheKey = () => 'hexarch-city'
    this.mesh = new Mesh(merge(parts), material)
    if (city.missing) desaturate(this.mesh.geometry)
    this.mesh.castShadow = this.mesh.receiveShadow = true
  }

  static signatureOf(c: WorldCity): string {
    return [c.id, c.color, c.size, c.missing].join()
  }

  /** 0 to 1: how much is going on, shown as lit windows. */
  setBustle(value: number): void {
    this.bustle.value = value
  }

  dispose(): void {
    this.mesh.geometry.dispose()
    this.mesh.material.dispose()
  }

  private build(parts: BufferGeometry[], city: WorldCity, random: () => number): number {
    const plan = PLANS[city.size]
    const banner = bannerColor(city.color)
    const taken: { x: number; z: number; r: number }[] = []
    let height: number

    if (city.size === 1) {
      height = this.watchtower(parts, 0, -0.08, banner, 0.52)
      taken.push({ x: 0, z: -0.08, r: 0.13 })
    } else if (city.size === 2) {
      height = this.chapel(parts, 0, -0.06, banner)
      taken.push({ x: 0, z: -0.06, r: 0.2 })
    } else if (city.size === 3) {
      height = this.keep(parts, 0, -0.1, banner)
      taken.push({ x: 0, z: -0.1, r: 0.27 })
    } else {
      height = this.basilica(parts, 0, -0.1, banner)
      taken.push({ x: 0, z: -0.1, r: 0.33 })
      for (const [x, z, h] of [[-0.44, -0.3, 0.78], [0.46, -0.24, 0.66], [0.36, 0.34, 0.55]] as const) {
        this.watchtower(parts, x, z, banner, h)
        taken.push({ x, z, r: 0.1 })
      }
    }
    if (plan.wall) this.wall(parts, banner)

    for (let i = 0, tries = 0; i < plan.houses && tries < 600; tries++) {
      const angle = random() * Math.PI * 2
      const r = Math.sqrt(random()) * plan.radius
      const x = Math.cos(angle) * r
      const z = Math.sin(angle) * r
      const size = 0.075 + random() * 0.035
      if (taken.some((t) => Math.hypot(t.x - x, t.z - z) < t.r + size * 0.92)) continue
      taken.push({ x, z, r: size })
      const floors = random() < plan.tall ? 1.9 : 1
      // Rows of houses face the middle of town, a little out of true.
      const turn = Math.round(angle / (Math.PI / 6)) * (Math.PI / 6) + (random() - 0.5) * 0.25
      this.house(parts, x, z, size, floors * (0.1 + random() * 0.04), turn, random)
      if (this.chimneys.length < 4 && random() < 0.4) this.chimneys.push({ x, y: floors * 0.13 + 0.12, z })
      i++
    }
    if (!this.chimneys.length) this.chimneys.push({ x: taken.at(-1)!.x, y: 0.24, z: taken.at(-1)!.z })
    return height
  }

  private house(parts: BufferGeometry[], x: number, z: number, size: number, height: number, turn: number, random: () => number): void {
    const wall = WALLS[Math.floor(random() * WALLS.length)]!
    const roof = new Color(ROOFS[Math.floor(random() * ROOFS.length)]!).offsetHSL(0, 0, (random() - 0.5) * 0.05)
    const w = size * 1.5
    const d = size * 1.12
    const at = { x, z, ry: turn }
    parts.push(part(place(new BoxGeometry(w, height + 0.1, d), { ...at, y: height / 2 - 0.05 }), wall, { ground: 0.35, height: 0.12 }))
    parts.push(part(place(gable(w * 1.16, size * 0.85, d * 1.28), { ...at, y: height - 0.004 }), roof))
    for (const side of [1, -1]) {
      for (const along of [-0.26, 0.26]) {
        for (let level = 0.055; level < height - 0.02; level += 0.1) {
          const pane = place(new BoxGeometry(0.022, 0.034, 0.004), { x: along * w, y: level, z: (side * d) / 2 })
          parts.push(part(place(pane, at), '#5a4a3e', { marks: WINDOW }))
        }
      }
    }
  }

  private watchtower(parts: BufferGeometry[], x: number, z: number, banner: string, height: number): number {
    parts.push(part(place(new CylinderGeometry(0.06, 0.075, height + 0.1, 10), { x, y: height / 2 - 0.05, z }), WALLS[2]!, { ground: 0.3, height: 0.25 }))
    parts.push(part(place(new CylinderGeometry(0.082, 0.07, 0.05, 10), { x, y: height, z }), STONE))
    parts.push(part(place(new ConeGeometry(0.1, 0.22, 10), { x, y: height + 0.13, z }), banner))
    for (const turn of [-0.5, 0.5]) {
      const pane = place(new BoxGeometry(0.022, 0.05, 0.01), { y: height - 0.07, z: 0.062, ry: 0 })
      parts.push(part(place(pane, { x, z, ry: turn }), '#5a4a3e', { marks: WINDOW }))
    }
    this.flag(parts, x, height + 0.22, z, banner, 0.16)
    return height + 0.42
  }

  private chapel(parts: BufferGeometry[], x: number, z: number, banner: string): number {
    parts.push(part(place(new BoxGeometry(0.34, 0.32, 0.17), { x, y: 0.1, z }), WALLS[2]!, { ground: 0.3, height: 0.2 }))
    parts.push(part(place(gable(0.38, 0.15, 0.22), { x, y: 0.255, z }), '#5e7188'))
    for (const dx of [-0.1, 0, 0.1]) parts.push(part(place(new BoxGeometry(0.03, 0.09, 0.006), { x: x + dx, y: 0.15, z: z + 0.086 }), '#5a4a3e', { marks: WINDOW }))
    parts.push(part(place(new BoxGeometry(0.13, 0.62, 0.13), { x: x - 0.2, y: 0.24, z }), WALLS[0]!, { ground: 0.3, height: 0.25 }))
    parts.push(part(place(new ConeGeometry(0.115, 0.27, 4), { x: x - 0.2, y: 0.68, z, ry: Math.PI / 4 }), banner))
    parts.push(part(place(new BoxGeometry(0.035, 0.08, 0.006), { x: x - 0.2, y: 0.44, z: z + 0.066 }), '#5a4a3e', { marks: WINDOW }))
    this.flag(parts, x - 0.2, 0.8, z, banner, 0.18)
    return 1
  }

  private keep(parts: BufferGeometry[], x: number, z: number, banner: string): number {
    parts.push(part(place(new BoxGeometry(0.36, 0.52, 0.28), { x, y: 0.18, z }), WALLS[0]!, { ground: 0.35, height: 0.3 }))
    parts.push(part(place(gable(0.38, 0.18, 0.31), { x, y: 0.435, z }), '#5e7188'))
    for (const [dx, dz, h] of [[-0.19, 0.12, 0.62], [0.19, 0.12, 0.62], [0.19, -0.13, 0.8]] as const) {
      parts.push(part(place(new CylinderGeometry(0.066, 0.075, h + 0.1, 10), { x: x + dx, y: h / 2 - 0.05, z: z + dz }), WALLS[2]!, { ground: 0.3, height: 0.3 }))
      parts.push(part(place(new CylinderGeometry(0.085, 0.07, 0.045, 10), { x: x + dx, y: h, z: z + dz }), STONE))
      parts.push(part(place(new ConeGeometry(0.1, 0.25, 10), { x: x + dx, y: h + 0.145, z: z + dz }), banner))
      parts.push(part(place(new BoxGeometry(0.02, 0.06, 0.01), { x: x + dx, y: h - 0.1, z: z + dz + 0.067 }), '#5a4a3e', { marks: WINDOW }))
    }
    for (const dx of [-0.07, 0.07]) parts.push(part(place(new BoxGeometry(0.035, 0.1, 0.006), { x: x + dx, y: 0.3, z: z + 0.142 }), '#5a4a3e', { marks: WINDOW }))
    this.flag(parts, x + 0.19, 1.04, z - 0.13, banner, 0.24)
    return 1.3
  }

  private basilica(parts: BufferGeometry[], x: number, z: number, banner: string): number {
    parts.push(part(place(new BoxGeometry(0.52, 0.42, 0.34), { x, y: 0.14, z }), WALLS[2]!, { ground: 0.35, height: 0.3 }))
    parts.push(part(place(gable(0.55, 0.15, 0.37), { x, y: 0.348, z }), '#5e7188'))
    parts.push(part(place(new CylinderGeometry(0.165, 0.175, 0.24, 18), { x, y: 0.5, z }), WALLS[0]!))
    parts.push(part(place(new CylinderGeometry(0.185, 0.185, 0.03, 18), { x, y: 0.62, z }), STONE))
    parts.push(part(place(new SphereGeometry(0.17, 18, 9, 0, Math.PI * 2, 0, Math.PI / 2), { x, y: 0.63, z, sy: 1.15 }), '#4d8a80'))
    parts.push(part(place(new CylinderGeometry(0.035, 0.045, 0.09, 8), { x, y: 0.86, z }), WALLS[2]!))
    parts.push(part(place(new ConeGeometry(0.05, 0.1, 8), { x, y: 0.95, z }), GOLD))
    for (let i = 0; i < 7; i++) {
      const a = (i / 6 - 0.5) * 2.6
      parts.push(part(place(new BoxGeometry(0.028, 0.09, 0.008), { x: x + Math.sin(a) * 0.172, y: 0.5, z: z + Math.cos(a) * 0.172, ry: a }), '#5a4a3e', { marks: WINDOW }))
    }
    for (const side of [-1, 1]) {
      parts.push(part(place(new BoxGeometry(0.11, 0.82, 0.11), { x: x + side * 0.24, y: 0.34, z: z + 0.16 }), WALLS[0]!, { ground: 0.3, height: 0.3 }))
      parts.push(part(place(new ConeGeometry(0.095, 0.26, 4), { x: x + side * 0.24, y: 0.88, z: z + 0.16, ry: Math.PI / 4 }), banner))
      parts.push(part(place(new BoxGeometry(0.03, 0.09, 0.006), { x: x + side * 0.24, y: 0.62, z: z + 0.217 }), '#5a4a3e', { marks: WINDOW }))
    }
    this.flag(parts, x, 0.98, z, banner, 0.28)
    return 1.35
  }

  /** A hexagonal curtain wall, echoing the hex it stands on, open towards the viewer. */
  private wall(parts: BufferGeometry[], banner: string): void {
    const radius = 0.8
    for (let i = 0; i < 6; i++) {
      const corner = (Math.PI / 3) * i + Math.PI / 6
      const x = Math.cos(corner) * radius
      const z = Math.sin(corner) * radius
      parts.push(part(place(new CylinderGeometry(0.056, 0.066, 0.3, 8), { x, y: 0.07, z }), STONE, { ground: 0.35, height: 0.15 }))
      parts.push(part(place(new ConeGeometry(0.078, 0.12, 8), { x, y: 0.28, z }), banner))
      const middle = corner + Math.PI / 6
      const reach = radius * Math.cos(Math.PI / 6)
      const length = radius - 0.09
      parts.push(part(
        place(new BoxGeometry(length, 0.24, 0.045), { x: Math.cos(middle) * reach, y: 0.03, z: Math.sin(middle) * reach, ry: Math.PI / 2 - middle }),
        STONE, { ground: 0.4, height: 0.16 },
      ))
    }
  }

  private flag(parts: BufferGeometry[], x: number, y: number, z: number, banner: string, pole: number): void {
    parts.push(part(place(new CylinderGeometry(0.007, 0.007, pole, 5), { x, y: y + pole / 2, z }), '#6b5136'))
    const cloth = flagCloth(pole * 1.25, pole * 0.62)
    const g = part(place(cloth, { x, y: y + pole * 0.66, z }), banner, { marks: FLAG })
    // The free end waves, the hoist does not.
    const marks = g.getAttribute('aMark')
    const p = g.getAttribute('position')
    for (let i = 0; i < p.count; i++) marks.setX(i, 1 + (p.getX(i) - x))
    parts.push(g)
  }
}

function desaturate(geometry: BufferGeometry): void {
  const colors = geometry.getAttribute('color')
  for (let i = 0; i < colors.count; i++) {
    const grey = (colors.getX(i) * 0.3 + colors.getY(i) * 0.55 + colors.getZ(i) * 0.15) * 0.55
    colors.setXYZ(i, grey * 1.05, grey, grey * 0.94)
  }
}

/** A gabled roof: triangular prism with its ridge along x, resting on y = 0. */
function gable(length: number, height: number, depth: number): BufferGeometry {
  const l = length / 2
  const d = depth / 2
  const quad = (a: number[], b: number[], c: number[], e: number[]): number[][] => [a, b, c, a, c, e]
  const A = [-l, 0, d]
  const B = [l, 0, d]
  const C = [l, 0, -d]
  const D = [-l, 0, -d]
  const R = [-l, height, 0]
  const S = [l, height, 0]
  const g = new BufferGeometry()
  g.setAttribute('position', new BufferAttribute(new Float32Array([...quad(A, B, S, R), ...quad(C, D, R, S), B, C, S, D, A, R].flat()), 3))
  g.computeVertexNormals()
  return g
}

function flagCloth(length: number, height: number): BufferGeometry {
  const positions: number[] = []
  const columns = 6
  for (let i = 0; i < columns; i++) {
    const x0 = (i / columns) * length
    const x1 = ((i + 1) / columns) * length
    // Swallow-tailed: the last column narrows to its middle.
    const h = height / 2
    positions.push(x0, -h, 0, x1, -h, 0, x1, h, 0, x0, -h, 0, x1, h, 0, x0, h, 0)
  }
  const g = new BufferGeometry()
  g.setAttribute('position', new BufferAttribute(new Float32Array(positions), 3))
  g.computeVertexNormals()
  return g
}
