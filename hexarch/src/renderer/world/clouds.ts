import { Group, Mesh, PlaneGeometry, ShaderMaterial } from 'three'
import { WORLD_UNIFORMS_GLSL, type WorldUniforms } from './glsl'
import { glslColor } from './palette'

const LAYERS = [
  { y: 0.9, scale: 0.034, cover: 0.0 },
  { y: 1.8, scale: 0.027, cover: 0.05 },
  { y: 2.8, scale: 0.021, cover: 0.12 },
]

/** Banks of cloud over the edge of the known world: a few flat layers, whose parallax gives them body. */
export class Clouds {
  readonly group = new Group()
  private readonly geometry = new PlaneGeometry(700, 700).rotateX(-Math.PI / 2)
  private readonly materials: ShaderMaterial[] = []

  constructor(uniforms: WorldUniforms) {
    LAYERS.forEach((layer, i) => {
      const material = new ShaderMaterial({
        uniforms: { ...uniforms, uScale: { value: layer.scale }, uCover: { value: layer.cover }, uSeed: { value: i * 0.37 } },
        vertexShader: 'varying vec3 vWorld;\nvoid main() { vWorld = (modelMatrix * vec4(position, 1.0)).xyz; gl_Position = projectionMatrix * viewMatrix * vec4(vWorld, 1.0); }',
        fragmentShader: CLOUD_GLSL,
        transparent: true,
        depthWrite: false,
      })
      const mesh = new Mesh(this.geometry, material)
      mesh.position.y = layer.y
      mesh.renderOrder = 10 + i
      mesh.frustumCulled = false
      this.materials.push(material)
      this.group.add(mesh)
    })
  }

  centerOn(x: number, z: number): void {
    this.group.position.set(x, 0, z)
  }

  dispose(): void {
    this.geometry.dispose()
    for (const m of this.materials) m.dispose()
  }
}

const CLOUD_GLSL = /* glsl */ `
${WORLD_UNIFORMS_GLSL}
uniform float uScale;
uniform float uCover;
uniform float uSeed;
varying vec3 vWorld;

float puff(vec2 p) {
  vec2 drift = vec2(uTime * 0.0021, uTime * 0.0007);
  float big = texture2D(uNoise, p * uScale * 0.32 + drift + uSeed).r;
  float mid = texture2D(uNoise, p * uScale + drift * 1.8 + uSeed * 2.0).r;
  float small = texture2D(uNoise, p * uScale * 3.1 + drift * 3.0).r;
  return big * 0.5 + mid * 0.38 + small * 0.2;
}

void main() {
  vec2 p = vWorld.xz;
  float known = knownAt(p);
  /* A bank just outside the edge, thinning to scattered wisps over the parchment. */
  float bank = smoothstep(1.2, -3.0, known) * (1.0 - 0.8 * smoothstep(-6.0, -17.0, known));
  if (bank <= 0.01) discard;
  float density = puff(p);
  float threshold = mix(0.78, 0.43, bank) + uCover;
  float alpha = smoothstep(threshold, threshold + 0.17, density) * smoothstep(0.0, 0.25, bank);
  if (alpha <= 0.01) discard;
  /* Lit from the sun's side by comparing density a step towards it. */
  float lit = clamp((density - puff(p + vec2(-1.3, 0.9))) * 3.4 + 0.55, 0.0, 1.0);
  vec3 color = mix(${glslColor('#c9b79a')}, ${glslColor('#fff8e8')}, lit);
  gl_FragColor = vec4(color, alpha * 0.8);
  #include <colorspace_fragment>
}
`
