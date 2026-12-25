import { MeshDepthMaterial, MeshLambertMaterial, type Material } from 'three'
import { bindUniforms, inject, type WorldUniforms } from './glsl'
import { BASE_HEIGHT } from './figures'

/** Per-instance poses, played entirely on the GPU: a standing army costs no CPU per frame. */
export const POSE = { still: 0, idle: 1, working: 2 } as const

/** How each engine's figure moves its tool: tap a staff, swing a hammer, turn a key. */
export type ToolMotion = 'tap' | 'swing' | 'turn' | 'hop'
const MOTION: Record<ToolMotion, number> = { tap: 0, swing: 1, turn: 2, hop: 3 }

const POSE_GLSL = /* glsl */ `
uniform float uTime;
uniform float uMotion;
attribute vec3 aMark;
attribute vec3 aCloth;
/* x pose, y phase, z forward lean, w how much color is left */
attribute vec4 aPose;

void turnX(inout vec3 p, vec3 pivot, float a) {
  vec3 d = p - pivot;
  float c = cos(a), s = sin(a);
  p = pivot + vec3(d.x, d.y * c - d.z * s, d.y * s + d.z * c);
}
void turnZ(inout vec3 p, vec3 pivot, float a) {
  vec3 d = p - pivot;
  float c = cos(a), s = sin(a);
  p = pivot + vec3(d.x * c - d.y * s, d.x * s + d.y * c, d.z);
}

void posed(inout vec3 p, inout vec3 n) {
  if (p.y < ${(BASE_HEIGHT + 0.001).toFixed(4)} && uMotion < 2.5) return;
  float working = step(1.5, aPose.x);
  float idle = step(0.5, aPose.x) - working;
  float t = uTime + aPose.y;
  vec3 foot = vec3(0.0, ${BASE_HEIGHT.toFixed(3)}, 0.0);
  float beat = fract(t * 0.95);
  if (uMotion > 2.5) {
    p.y += working * abs(sin(t * 4.4)) * 0.07;
  } else if (uMotion > 1.5) {
    if (aMark.x > 0.5) turnZ(p, vec3(0.05, 0.57, -0.12), working * t * 2.2);
    turnZ(p, foot, working * sin(t * 6.0) * 0.06);
  } else if (uMotion > 0.5) {
    /* Wind up slowly, strike fast. */
    float raise = smoothstep(0.0, 0.62, beat) - smoothstep(0.7, 0.8, beat);
    if (aMark.x > 0.5) {
      float a = working * mix(1.25, -0.35, raise);
      turnX(p, vec3(0.28, 0.56, 0.02), a);
      turnX(n, vec3(0.0), a);
    }
    turnX(p, foot, working * mix(0.13, -0.06, raise));
  } else {
    float lift = smoothstep(0.0, 0.5, beat) - smoothstep(0.62, 0.72, beat);
    if (aMark.x > 0.5) p.y += working * lift * 0.12;
    turnX(p, foot, working * mix(0.06, -0.04, lift));
    turnZ(p, foot, working * sin(t * 1.9) * 0.05);
  }
  turnZ(p, foot, idle * sin(t * 1.15) * 0.035);
  turnX(p, foot, aPose.z + idle * sin(t * 0.83 + 1.0) * 0.018);
  turnX(n, vec3(0.0), aPose.z);
}
`

export function createFigureMaterials(uniforms: WorldUniforms, motion: ToolMotion): { surface: Material; depth: Material } {
  const surface = new MeshLambertMaterial({ vertexColors: true })
  const depth = new MeshDepthMaterial()
  const own = { uTime: uniforms.uTime, uMotion: { value: MOTION[motion] } }
  surface.onBeforeCompile = (shader) => {
    bindUniforms(shader, own)
    let vertex = shader.vertexShader.replace('void main() {', `${POSE_GLSL}\nvarying vec2 vState;\nvoid main() {`)
    vertex = inject(vertex, 'beginnormal_vertex', 'vec3 posedPosition = position;\nvec3 objectNormal = normal;\nposed(posedPosition, objectNormal);')
    vertex = inject(vertex, 'begin_vertex', 'vec3 transformed = posedPosition;')
    vertex = inject(vertex, 'color_vertex', /* glsl */ `
      #include <color_vertex>
      vColor.rgb *= mix(vec3(1.0), aCloth, aMark.y);
      vState = vec2(aPose.w, aMark.z * step(0.5, aPose.x + step(0.99, aPose.w)));`)
    shader.vertexShader = vertex
    let fragment = shader.fragmentShader.replace('void main() {', 'uniform float uTime;\nvarying vec2 vState;\nvoid main() {')
    fragment = inject(fragment, 'color_fragment', /* glsl */ `
      #include <color_fragment>
      /* Drained of color, a piece looks like unpainted stone. */
      float grey = dot(diffuseColor.rgb, vec3(0.3, 0.55, 0.15));
      diffuseColor.rgb = mix(vec3(grey * 0.75 + 0.07) * vec3(1.0, 0.97, 0.92), diffuseColor.rgb, vState.x);
      totalEmissiveRadiance += diffuseColor.rgb * vState.y * (0.9 + 0.35 * sin(uTime * 3.0));`)
    /* A rim of sky light lifts the figure off the ground behind it. */
    fragment = inject(fragment, 'opaque_fragment', /* glsl */ `
      float rim = pow(1.0 - saturate(dot(normalize(vViewPosition), normal)), 3.0);
      outgoingLight += vec3(1.0, 0.86, 0.62) * rim * 0.22 * vState.x;
      #include <opaque_fragment>`)
    shader.fragmentShader = fragment
  }
  depth.onBeforeCompile = (shader) => {
    bindUniforms(shader, own)
    shader.vertexShader = inject(
      shader.vertexShader.replace('void main() {', `${POSE_GLSL}\nvoid main() {`),
      'begin_vertex',
      'vec3 transformed = position;\nvec3 ignored = vec3(0.0);\nposed(transformed, ignored);',
    )
  }
  return { surface, depth }
}
