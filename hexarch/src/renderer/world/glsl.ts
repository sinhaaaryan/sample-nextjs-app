import { Color, Vector2, Vector3, Vector4, type DataTexture, type IUniform, type WebGLProgramParametersWithUniforms } from 'three'
import { SKETCH } from './known'
import { BANNER_COLORS, glslColor, LOOK, NEEDS } from './palette'
import { STEP } from './surface'

/** Uniforms shared by reference between every material on the map, so that each is set once per frame. */
export interface WorldUniforms {
  [name: string]: IUniform
  uTime: IUniform<number>
  uNoise: IUniform<DataTexture | null>
  /** One texel per surface sample: height, distance to river bank. */
  uRegion: IUniform<DataTexture | null>
  /** One texel per world unit: signed distance to the known edge. */
  uKnown: IUniform<DataTexture | null>
  uOrigin: IUniform<Vector2>
  /** One texel per hex: owner id, banner color, farmland, loop weight. */
  uHexes: IUniform<DataTexture | null>
  uHexOrigin: IUniform<Vector2>
  /** Axial q, r; strength; 1 when the hex cannot be moved to. */
  uHover: IUniform<Vector4>
  uSelected: IUniform<Vector4>
  uBanners: IUniform<Color[]>
  /** World units per CSS pixel at the center of the view. */
  uPixel: IUniform<number>
  uSun: IUniform<Vector3>
}

export function createWorldUniforms(): WorldUniforms {
  return {
    uTime: { value: 0 },
    uNoise: { value: null },
    uRegion: { value: null },
    uKnown: { value: null },
    uOrigin: { value: new Vector2() },
    uHexes: { value: null },
    uHexOrigin: { value: new Vector2() },
    uHover: { value: new Vector4(0, 0, 0, 0) },
    uSelected: { value: new Vector4(0, 0, 0, 0) },
    uBanners: { value: BANNER_COLORS.map((c) => new Color(c)) },
    uPixel: { value: 0.02 },
    uSun: { value: new Vector3(-0.62, 0.62, 0.42).normalize() },
  }
}

export const WORLD_UNIFORMS_GLSL = /* glsl */ `
uniform float uTime;
uniform sampler2D uNoise;
uniform sampler2D uRegion;
uniform sampler2D uKnown;
uniform vec2 uOrigin;
uniform float uPixel;

/* Height and river distance at a point; beyond the region, open sea. */
vec2 regionAt(vec2 p) {
  vec2 size = vec2(textureSize(uRegion, 0));
  vec2 uv = ((p - uOrigin) / ${STEP.toFixed(2)} + 0.5) / size;
  if (uv.x < 0.0 || uv.y < 0.0 || uv.x > 1.0 || uv.y > 1.0) return vec2(-0.9, 2.0);
  return texture2D(uRegion, uv).rg;
}

/* Signed distance to the known edge, positive inside. */
float knownAt(vec2 p) {
  vec2 size = vec2(textureSize(uKnown, 0));
  vec2 cell = p - uOrigin;
  vec2 inside = clamp(cell, vec2(0.0), size - 1.0);
  return texture2D(uKnown, (inside + 0.5) / size).r - distance(cell, inside);
}

/* 0 in the known world, 1 on parchment, with a ragged watercolor edge between them. */
float unknownAt(vec2 p, float known) {
  float ragged = (texture2D(uNoise, p * 0.035).r - 0.5) * 3.6 + (texture2D(uNoise, p * 0.16).r - 0.5) * 1.5;
  return 1.0 - smoothstep(-0.9, 0.7, known + ragged - 0.6);
}
`

/** Everything that depends on the hex under a fragment, plus the parchment the unexplored world fades into. */
export const GROUND_GLSL = /* glsl */ `
uniform sampler2D uHexes;
uniform vec2 uHexOrigin;
uniform vec4 uHover;
uniform vec4 uSelected;
uniform vec3 uBanners[${BANNER_COLORS.length}];

const vec2 HEX_DIRS[6] = vec2[6](
  vec2(1.0, 0.0), vec2(0.5, -0.8660254), vec2(-0.5, -0.8660254),
  vec2(-1.0, 0.0), vec2(-0.5, 0.8660254), vec2(0.5, 0.8660254));
const vec2 HEX_STEPS[6] = vec2[6](
  vec2(1.0, 0.0), vec2(1.0, -1.0), vec2(0.0, -1.0), vec2(-1.0, 0.0), vec2(-1.0, 1.0), vec2(0.0, 1.0));

vec2 hexOf(vec2 p) {
  vec2 f = vec2(0.5773503 * p.x - p.y / 3.0, p.y * 2.0 / 3.0);
  vec3 c = vec3(f, -f.x - f.y);
  vec3 r = floor(c + 0.5);
  vec3 d = abs(r - c);
  if (d.x > d.y && d.x > d.z) r.x = -r.y - r.z;
  else if (d.y > d.z) r.y = -r.x - r.z;
  return r.xy;
}
vec2 hexCenter(vec2 h) { return vec2(1.7320508 * (h.x + h.y * 0.5), 1.5 * h.y); }

vec4 hexData(vec2 h) {
  ivec2 cell = ivec2(vec2(h.x + floor(h.y * 0.5), h.y) - uHexOrigin);
  ivec2 size = textureSize(uHexes, 0);
  if (cell.x < 0 || cell.y < 0 || cell.x >= size.x || cell.y >= size.y) return vec4(0.0);
  return floor(texelFetch(uHexes, cell, 0) * 255.0 + 0.5);
}

/* Light pooled on the ground: territory lines, hover, selection and the pulse of a hex that needs orders. */
void paintOverlays(inout vec3 albedo, inout vec3 light, vec2 p, float onWater) {
  vec2 hex = hexOf(p);
  vec2 local = p - hexCenter(hex);
  vec4 data = hexData(hex);
  float edge = 1.0;
  float border = 1.0;
  for (int i = 0; i < 6; i++) {
    float d = 0.8660254 - dot(local, HEX_DIRS[i]);
    edge = min(edge, d);
    if (data.r > 0.5 && d < 0.6 && abs(hexData(hex + HEX_STEPS[i]).r - data.r) > 0.5) border = min(border, d);
  }

  /* Hex edges: a broken ink line that dissolves with distance. */
  float ink = texture2D(uNoise, p * 0.37).r;
  float gridWidth = max(0.012, uPixel * 0.75);
  float grid = (1.0 - smoothstep(gridWidth, gridWidth * 2.4, edge)) * smoothstep(0.1, 0.028, uPixel);
  albedo *= 1.0 - grid * mix(0.24, 0.1, onWater) * smoothstep(0.2, 0.55, ink);

  if (border < 1.0) {
    vec3 banner = uBanners[int(data.g)];
    float line = max(0.05, uPixel * 2.3);
    float band = smoothstep(0.02, 0.035, border) * (1.0 - smoothstep(line + 0.02, line + 0.045, border));
    float halo = exp(-border * 5.5);
    float breath = 0.92 + 0.08 * sin(uTime * 0.8 + p.x * 0.7 + p.y * 0.5);
    /* A bright line between the neighbor and a wash of the city's color, with a dark hairline outside it. */
    albedo = mix(albedo, banner, halo * 0.6);
    albedo = mix(albedo, min(banner * 1.5 + 0.03, vec3(1.0)), band);
    albedo *= 1.0 - 0.5 * (1.0 - smoothstep(0.012, 0.028, border)) * (1.0 - onWater);
    light += banner * (band * 0.45 + halo * 0.2) * breath;
  }

  if (data.a > 0.5) {
    float blocking = step(1.5, data.a);
    vec3 tint = mix(${glslColor(LOOK)}, ${glslColor(NEEDS)}, blocking);
    float beat = 0.5 + 0.5 * cos(uTime * mix(1.2, 3.2, blocking));
    float rim = exp(-edge * mix(16.0, 7.0, blocking * beat));
    float wave = fract(uTime * 0.5);
    float sweep = blocking * (1.0 - smoothstep(0.0, 0.07, abs(edge - (1.0 - wave) * 0.86))) * (1.0 - wave);
    float amount = mix(0.55, 1.0, blocking) * rim + sweep * 0.7;
    albedo = mix(albedo, tint, clamp(amount, 0.0, 1.0));
    light += tint * amount * mix(0.2, 0.42, blocking);
  }

  vec3 ivory = vec3(1.0, 0.9, 0.68);
  if (uSelected.z > 0.0 && distance(hex, uSelected.xy) < 0.1) {
    float line = smoothstep(0.03, 0.05, edge) * (1.0 - smoothstep(0.085, 0.11, edge));
    float amount = (line + 0.35 * exp(-edge * 7.0)) * uSelected.z;
    albedo = mix(albedo, ivory, clamp(amount, 0.0, 1.0));
    light += ivory * amount * 0.45;
  }
  if (uHover.z > 0.0 && distance(hex, uHover.xy) < 0.1) {
    vec3 tint = mix(ivory, vec3(0.75, 0.12, 0.08), uHover.w);
    float amount = (0.1 + 0.5 * (1.0 - smoothstep(0.03, 0.06, edge))) * uHover.z;
    albedo = mix(albedo, tint, amount);
    light += tint * amount * 0.25;
  }
}

/* Aged paper on which the nearest unexplored coasts are already sketched in ink. */
vec3 parchmentAt(vec2 p, float known, float height) {
  float stain = texture2D(uNoise, p * 0.011).r;
  float blotch = texture2D(uNoise, p * 0.06 + 0.3).r;
  float fiber = texture2D(uNoise, p * vec2(0.5, 0.13)).g;
  vec3 paper = mix(${glslColor('#d9bf86')}, ${glslColor('#eedfb6')}, smoothstep(0.25, 0.7, stain));
  paper *= 0.93 + 0.09 * smoothstep(0.35, 0.75, blotch) + 0.09 * (fiber - 0.5);

  float near = smoothstep(-${SKETCH.toFixed(1)}, -1.0, known + (blotch - 0.5) * 4.0);
  if (near > 0.0) {
    vec3 sepia = ${glslColor('#5f3f22')};
    float px = clamp(fwidth(height), 0.002, 0.2);
    float coast = 1.0 - smoothstep(px * 0.8, px * 2.0, abs(height));
    float echo = 1.0 - smoothstep(px * 0.5, px * 1.4, abs(height + 0.085));
    float echo2 = 1.0 - smoothstep(px * 0.5, px * 1.4, abs(height + 0.15));
    float land = smoothstep(-0.01, 0.02, height);
    /* Hatching on the shaded side of the hills. */
    float relief = clamp((regionAt(p - vec2(0.3, 0.0)).x - regionAt(p + vec2(0.3, 0.0)).x) * 1.1, -0.35, 1.0) * smoothstep(0.2, 0.5, height);
    relief *= 0.65 + 0.35 * sin((p.x + p.y * 1.7) * 26.0) * smoothstep(0.04, 0.02, uPixel);
    paper = mix(paper, paper * vec3(0.9, 0.82, 0.66), land * near * 0.7);
    paper = mix(paper, sepia, near * (coast * 0.8 + echo * 0.36 + echo2 * 0.2));
    paper = mix(paper, sepia, near * 0.6 * relief);
  }
  return paper;
}
`

/** Adds the shared uniforms to a built-in material. */
export function bindUniforms(shader: WebGLProgramParametersWithUniforms, uniforms: Record<string, IUniform>): void {
  Object.assign(shader.uniforms, uniforms)
}

/** Replaces one `#include`, and fails loudly if a three.js upgrade renamed it. */
export function inject(source: string, chunk: string, code: string): string {
  const include = `#include <${chunk}>`
  if (!source.includes(include)) throw new Error(`Shader chunk ${chunk} not found`)
  return source.replace(include, code)
}
