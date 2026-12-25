import {
  AdditiveBlending, BufferAttribute, BufferGeometry, CustomBlending, DoubleSide, Group, InstancedBufferAttribute, InstancedBufferGeometry,
  Mesh, NormalBlending, OctahedronGeometry, OneFactor, OneMinusSrcAlphaFactor, PlaneGeometry, ShaderMaterial, type IUniform,
} from 'three'
import type { WorldUniforms } from './glsl'
import { glslColor, NEEDS } from './palette'

/** A set of quads or small shapes positioned per instance, animated entirely in the shader. */
class Billboards {
  readonly mesh: Mesh<InstancedBufferGeometry, ShaderMaterial>
  private capacity = 0

  constructor(shape: BufferGeometry, material: ShaderMaterial, order: number) {
    const geometry = new InstancedBufferGeometry()
    geometry.setIndex(shape.index)
    for (const [name, attribute] of Object.entries(shape.attributes)) geometry.setAttribute(name, attribute as BufferAttribute)
    this.mesh = new Mesh(geometry, material)
    this.mesh.frustumCulled = false
    this.mesh.renderOrder = order
    this.set([])
  }

  /** Each entry: x, y, z, then four free parameters. */
  set(items: number[][]): void {
    const g = this.mesh.geometry
    if (items.length > this.capacity || !this.capacity) {
      g.dispose()
      this.capacity = Math.max(8, Math.ceil(items.length * 1.5))
      g.setAttribute('aAt', new InstancedBufferAttribute(new Float32Array(this.capacity * 3), 3))
      g.setAttribute('aData', new InstancedBufferAttribute(new Float32Array(this.capacity * 4), 4))
    }
    const at = g.getAttribute('aAt')
    const data = g.getAttribute('aData')
    items.forEach((item, i) => {
      at.setXYZ(i, item[0]!, item[1]!, item[2]!)
      data.setXYZW(i, item[3] ?? 0, item[4] ?? 0, item[5] ?? 0, item[6] ?? 0)
    })
    at.needsUpdate = data.needsUpdate = true
    g.instanceCount = items.length
    this.mesh.visible = items.length > 0
  }

  dispose(): void {
    this.mesh.geometry.dispose()
    this.mesh.material.dispose()
  }
}

const HEADER = /* glsl */ `
uniform float uTime;
uniform float uPixel;
attribute vec3 aAt;
attribute vec4 aData;
varying vec2 vUv;
varying vec4 vData;
`

/** Colors that both cover and glow, so that amber stays amber over snow and parchment. */
const glowing = {
  transparent: true,
  depthWrite: false,
  blending: CustomBlending,
  blendSrc: OneFactor,
  blendDst: OneMinusSrcAlphaFactor,
} as const

function material(uniforms: WorldUniforms, vertex: string, fragment: string, options: ConstructorParameters<typeof ShaderMaterial>[0]): ShaderMaterial {
  const own: Record<string, IUniform> = { uTime: uniforms.uTime, uPixel: uniforms.uPixel, uSun: uniforms.uSun }
  return new ShaderMaterial({
    uniforms: own,
    vertexShader: `${HEADER}\nvoid main() {\n vUv = uv; vData = aData;\n${vertex}\n}`,
    fragmentShader: `uniform float uTime;\nuniform float uPixel;\nuniform vec3 uSun;\nvarying vec2 vUv;\nvarying vec4 vData;\nvoid main() {\n${fragment}\n#include <colorspace_fragment>\n}`,
    ...options,
  })
}

/** Sizes are at least so many pixels (`uPixel` is world units per pixel), however far out the camera is. */
const BEAM = {
  vertex: /* glsl */ `
    float strength = aData.x;
    float wide = max(0.62, uPixel * 34.0) * mix(0.6, 1.0, strength);
    float tall = max(4.6, uPixel * 230.0) * mix(0.45, 1.0, strength);
    /* The camera never turns, so a quad facing south always faces it. */
    vec3 p = aAt + vec3(position.x * wide, (position.y + 0.5) * tall, 0.0);
    gl_Position = projectionMatrix * viewMatrix * vec4(p, 1.0);`,
  fragment: /* glsl */ `
    float x = abs(vUv.x - 0.5) * 2.0;
    float far = smoothstep(0.018, 0.045, uPixel);
    /* Fainter at the foot, where it would hide whoever is calling. */
    float fade = pow(1.0 - vUv.y, mix(1.35, 0.8, far)) * mix(0.45 * smoothstep(0.0, 0.04, vUv.y), 1.0, smoothstep(0.03, 0.2, vUv.y));
    float beat = 0.88 + 0.12 * cos(uTime * 3.2);
    float core = exp(-x * x * 80.0);
    float shaft = exp(-x * x * mix(13.0, 8.0, far)) * (1.0 - smoothstep(0.75, 1.0, x));
    float rising = 0.85 + 0.25 * smoothstep(0.35, 1.0, sin((vUv.y * 7.0 - uTime * 0.9) * 6.2831) * 0.5 + 0.5);
    vec3 color = ${glslColor(NEEDS)} * shaft * rising + vec3(1.0, 0.72, 0.3) * core * 0.6;
    float cover = clamp(shaft * 0.82 + core * 0.35, 0.0, 1.0);
    gl_FragColor = vec4(color, cover) * fade * beat;`,
}

/** Sonar rings on the ground that grow with the zoom, so that a call for orders is seen from anywhere. */
const PULSE = {
  vertex: /* glsl */ `
    float reach = max(1.05, uPixel * 46.0) * 2.0;
    vec3 p = aAt + vec3(position.x * reach, 0.06, position.z * reach);
    gl_Position = projectionMatrix * viewMatrix * vec4(p, 1.0);`,
  fragment: /* glsl */ `
    vec2 q = abs(vUv - 0.5) * 2.0;
    /* Pointy-top hexagonal distance. */
    float r = max(q.x * 1.1547, q.x * 0.57735 + q.y);
    float ring = 0.0;
    for (int i = 0; i < 2; i++) {
      float wave = fract(uTime * 0.42 + float(i) * 0.5);
      ring += exp(-pow((r - wave * 0.95) * 20.0, 2.0)) * pow(1.0 - wave, 1.2);
    }
    float far = smoothstep(0.016, 0.035, uPixel);
    float steady = exp(-pow((r - 0.5) * 20.0, 2.0)) * 0.8 * far;
    float a = clamp(ring + steady, 0.0, 1.0) * (1.0 - smoothstep(0.92, 1.0, r));
    gl_FragColor = vec4(${glslColor(NEEDS)} * a, a * 0.82);`,
}

/** Half width of the attention gem, which grows with the zoom. Flags make room for it. */
export const GEM_SIZE = { world: 0.12, pixels: 5.5 }

const GEM = {
  vertex: /* glsl */ `
    float size = max(${GEM_SIZE.world}, uPixel * ${GEM_SIZE.pixels.toFixed(1)});
    float a = uTime * 0.9 + aData.x;
    vec3 p = position;
    p.xz = mat2(cos(a), -sin(a), sin(a), cos(a)) * p.xz;
    vec3 n = normal;
    n.xz = mat2(cos(a), -sin(a), sin(a), cos(a)) * n.xz;
    vData.xyz = n;
    p = aAt + p * vec3(size, size * 1.5, size) + vec3(0.0, size * 1.6 + sin(uTime * 1.3 + aData.x) * 0.045, 0.0);
    gl_Position = projectionMatrix * viewMatrix * vec4(p, 1.0);`,
  fragment: /* glsl */ `
    vec3 n = normalize(vData.xyz);
    float lit = 0.62 + 0.55 * max(0.0, dot(n, uSun)) + 0.18 * n.y;
    gl_FragColor = vec4(mix(${glslColor('#2a608f')}, ${glslColor('#b4e0ff')}, lit * lit * 0.85) , 1.0);`,
}

/** aData: sway phase. A little triangular pennant on a pole planted by the base. */
const PENNANT = {
  vertex: /* glsl */ `
    vec3 p = position;
    float cloth = uv.x;
    p.y += sin(uTime * 2.6 + aData.x - cloth * 4.0) * 0.022 * cloth;
    p.z += sin(uTime * 3.1 + aData.x - cloth * 5.0) * 0.035 * cloth;
    p *= max(1.0, uPixel * 26.0);
    vData.x = normal.x;
    gl_Position = projectionMatrix * viewMatrix * vec4(aAt + p, 1.0);`,
  fragment: /* glsl */ `
    vec3 cloth = mix(${glslColor('#7d8c75')}, ${glslColor('#b6c4ab')}, 0.5 + 0.5 * sin(vUv.x * 5.0 + uTime * 2.6));
    gl_FragColor = vec4(mix(cloth, ${glslColor('#4d3a28')}, step(0.5, vData.x)), 1.0);`,
}

/** aData: seed, spread, darkness. */
const SMOKE = {
  vertex: /* glsl */ `
    float life = fract(uTime * 0.16 + aData.x);
    float size = (0.08 + life * 0.32) * aData.y;
    vec3 drift = vec3(0.32 * life + sin(aData.x * 40.0 + life * 5.0) * 0.05, life * 1.05, 0.0) * aData.y;
    vec4 view = viewMatrix * vec4(aAt + drift, 1.0);
    view.xy += position.xy * size * 2.0;
    vData.w = life;
    gl_Position = projectionMatrix * view;`,
  fragment: /* glsl */ `
    float r = length(vUv - 0.5) * 2.0;
    float wisp = 0.75 + 0.25 * sin(vUv.x * 9.0 + vData.x * 50.0) * sin(vUv.y * 8.0 + vData.x * 31.0);
    float a = (1.0 - smoothstep(0.25, 1.0, r)) * smoothstep(0.0, 0.12, vData.w) * pow(1.0 - vData.w, 1.4) * wisp;
    vec3 color = mix(${glslColor('#f1ebdd')}, ${glslColor('#2a2524')}, vData.z);
    gl_FragColor = vec4(color, min(1.0, a * mix(0.62, 1.25, vData.z)));`,
}

/** aData: seed, reach, hue (0 gold motes rising, 1 sparks flying). */
const SPARK = {
  vertex: /* glsl */ `
    float beat = fract(uTime * mix(0.55, 0.95, aData.z) + aData.x);
    float angle = aData.w;
    vec3 rise = vec3(cos(angle) * 0.13, beat * 0.5, sin(angle) * 0.13);
    /* Sparks leave the anvil when the hammer lands, at 0.8 of the beat. */
    float t = clamp((fract(uTime * 0.95 + aData.x) - 0.78) / 0.22, 0.0, 1.0);
    vec3 fly = vec3(cos(angle) * 0.42 * t, 0.42 * t - 0.62 * t * t, 0.12 + abs(sin(angle)) * 0.3 * t);
    float alive = mix(sin(beat * 3.1416), step(0.01, t) * (1.0 - t), aData.z);
    vData.w = alive;
    vec4 view = viewMatrix * vec4(aAt + mix(rise, fly, aData.z) * aData.y, 1.0);
    view.xy += position.xy * max(0.05, uPixel * 1.6) * aData.y;
    gl_Position = projectionMatrix * view;`,
  fragment: /* glsl */ `
    float r = length(vUv - 0.5) * 2.0;
    float a = (exp(-r * r * 7.0)) * vData.w;
    vec3 color = mix(vec3(1.0, 0.78, 0.4), vec3(1.0, 0.62, 0.25), vData.z);
    gl_FragColor = vec4(color * a * 1.6, a);`,
}

/** The dashed brass ring around whoever is selected. aData: radius. */
const HALO = {
  vertex: /* glsl */ `
    float reach = max(aData.x, uPixel * 14.0) * 2.0;
    vec3 p = aAt + vec3(position.x * reach, 0.05, position.z * reach);
    gl_Position = projectionMatrix * viewMatrix * vec4(p, 1.0);`,
  fragment: /* glsl */ `
    vec2 q = (vUv - 0.5) * 2.0;
    float r = length(q);
    float angle = atan(q.y, q.x) / 6.2831853;
    float dash = smoothstep(0.1, 0.16, abs(fract(angle * 12.0 + uTime * 0.12) - 0.5));
    float line = smoothstep(0.8, 0.84, r) * (1.0 - smoothstep(0.93, 0.97, r)) * dash;
    float glow = exp(-pow((r - 0.88) * 8.0, 2.0)) * 0.22;
    gl_FragColor = vec4(vec3(1.0, 0.86, 0.55) * (line * 0.95 + glow), line * 0.95 + glow * 0.5);`,
}

function pennantShape(): BufferGeometry {
  const w = 0.016
  // Pole (normal.x = 1), then cloth in strips so that it can wave (uv.x runs along it).
  const positions: number[] = [-w, 0, 0, w, 0, 0, w, 0.86, 0, -w, 0, 0, w, 0.86, 0, -w, 0.86, 0]
  const uvs: number[] = Array(12).fill(0)
  const normals: number[] = Array.from({ length: 6 }, () => [1, 0, 0]).flat()
  const columns = 6
  const top = 0.84
  const drop = 0.24
  const length = 0.4
  for (let i = 0; i < columns; i++) {
    const a = i / columns
    const b = (i + 1) / columns
    const hi = (t: number): number => top - (drop / 2) * t
    const lo = (t: number): number => top - drop + (drop / 2) * t
    positions.push(a * length, lo(a), 0, b * length, lo(b), 0, b * length, hi(b), 0, a * length, lo(a), 0, b * length, hi(b), 0, a * length, hi(a), 0)
    uvs.push(a, 0, b, 0, b, 1, a, 0, b, 1, a, 1)
    for (let v = 0; v < 6; v++) normals.push(0, 0, 1)
  }
  const g = new BufferGeometry()
  g.setAttribute('position', new BufferAttribute(new Float32Array(positions), 3))
  g.setAttribute('normal', new BufferAttribute(new Float32Array(normals), 3))
  g.setAttribute('uv', new BufferAttribute(new Float32Array(uvs), 2))
  return g
}

export interface MarkerSet {
  /** Position of each call for orders; strength 1 for an open loop, less when it was put off. */
  beams: { x: number; y: number; z: number; strength: number }[]
  gems: { x: number; y: number; z: number }[]
  pennants: { x: number; y: number; z: number }[]
  /** `dark` for wreckage, otherwise chimney smoke. */
  smoke: { x: number; y: number; z: number; dark: boolean }[]
  motes: { x: number; y: number; z: number; scale: number; phase: number; sparks: boolean }[]
  halo?: { x: number; y: number; z: number; radius: number }
}

/** Everything that signals state above the ground. */
export class Markers {
  readonly group = new Group()
  private readonly beams: Billboards
  private readonly pulses: Billboards
  private readonly gems: Billboards
  private readonly pennants: Billboards
  private readonly smoke: Billboards
  private readonly motes: Billboards
  private readonly halo: Billboards

  constructor(uniforms: WorldUniforms) {
    const upright = new PlaneGeometry(1, 1)
    const flat = new PlaneGeometry(1, 1).rotateX(-Math.PI / 2)
    const make = (shape: BufferGeometry, look: { vertex: string; fragment: string }, options: ConstructorParameters<typeof ShaderMaterial>[0], order: number): Billboards => {
      const b = new Billboards(shape, material(uniforms, look.vertex, look.fragment, options), order)
      this.group.add(b.mesh)
      return b
    }
    // Rings ignore depth: hills must not hide a call for orders.
    this.pulses = make(flat, PULSE, { ...glowing, depthTest: false }, 20)
    this.halo = make(flat, HALO, { ...glowing, depthTest: true, polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4 }, 21)
    this.beams = make(upright, BEAM, { ...glowing, depthTest: false }, 22)
    this.smoke = make(upright, SMOKE, { transparent: true, depthWrite: false, blending: NormalBlending }, 23)
    this.motes = make(upright, SPARK, { transparent: true, depthWrite: false, blending: AdditiveBlending }, 24)
    this.gems = make(new OctahedronGeometry(1, 0), GEM, {}, 0)
    this.pennants = make(pennantShape(), PENNANT, { side: DoubleSide }, 0)
  }

  set(m: MarkerSet): void {
    this.beams.set(m.beams.map((b) => [b.x, b.y, b.z, b.strength]))
    this.pulses.set(m.beams.filter((b) => b.strength >= 1).map((b) => [b.x, b.y, b.z]))
    this.gems.set(m.gems.map((g, i) => [g.x, g.y, g.z, i * 1.7]))
    this.pennants.set(m.pennants.map((p, i) => [p.x, p.y, p.z, i * 2.3]))
    this.smoke.set(m.smoke.flatMap((s, k) => Array.from({ length: 7 }, (_, i) => [s.x, s.y, s.z, i / 7 + ((k * 0.37) % 1), s.dark ? 1.25 : 0.62, s.dark ? 1 : 0])))
    this.motes.set(m.motes.flatMap((s, k) => Array.from({ length: s.sparks ? 7 : 5 }, (_, i) => {
      const angle = i * 2.4 + k
      // Sparks of one hammer share its beat; motes drift independently.
      return [s.x, s.y, s.z, s.sparks ? s.phase * 0.95 : i / 5 + k * 0.13, s.scale, s.sparks ? 1 : 0, angle]
    })))
    this.halo.set(m.halo ? [[m.halo.x, m.halo.y, m.halo.z, m.halo.radius]] : [])
  }

  dispose(): void {
    for (const b of [this.beams, this.pulses, this.gems, this.pennants, this.smoke, this.motes, this.halo]) b.dispose()
  }
}

