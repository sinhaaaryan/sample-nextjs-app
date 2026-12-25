import { MeshDepthMaterial, MeshLambertMaterial, type Material } from 'three'
import { bindUniforms, GROUND_GLSL, inject, WORLD_UNIFORMS_GLSL, type WorldUniforms } from './glsl'
import { glslColor } from './palette'

const PARCHMENT_OUTPUT = /* glsl */ `
  outgoingLight = mix(outgoingLight, parchmentAt(vWorld.xz, known, region.x), unknown);
  /* Pigment gathers where the painting stops. */
  outgoingLight *= 1.0 - 0.18 * smoothstep(0.0, 0.45, unknown) * (1.0 - smoothstep(0.45, 0.95, unknown));
  #include <opaque_fragment>
`

export function createTerrainMaterial(uniforms: WorldUniforms): Material {
  const material = new MeshLambertMaterial()
  material.onBeforeCompile = (shader) => {
    bindUniforms(shader, uniforms)
    shader.vertexShader = inject(
      shader.vertexShader.replace(
        'void main() {',
        `${WORLD_UNIFORMS_GLSL}
        attribute vec4 aBiome;
        varying vec4 vBiome;
        varying vec3 vWorld;
        varying float vUp;
        void main() {`,
      ),
      'begin_vertex',
      /* glsl */ `
      vec3 transformed = position;
      transformed.y *= mix(0.12, 1.0, smoothstep(-2.6, 0.4, knownAt(position.xz)));
      vBiome = aBiome;
      vWorld = position;
      vUp = normal.y;`,
    )
    let fragment = shader.fragmentShader.replace(
      'void main() {',
      `${WORLD_UNIFORMS_GLSL}
      ${GROUND_GLSL}
      varying vec4 vBiome;
      varying vec3 vWorld;
      varying float vUp;
      ${TERRAIN_GLSL}
      void main() {
        vec2 region = regionAt(vWorld.xz);
        float known = knownAt(vWorld.xz);
        float unknown = unknownAt(vWorld.xz, known);
        vec3 poolLight = vec3(0.0);`,
    )
    fragment = inject(fragment, 'color_fragment', /* glsl */ `
      diffuseColor.rgb = paintLand(vWorld, vBiome, vUp, region.y);
      paintOverlays(diffuseColor.rgb, poolLight, vWorld.xz, 0.0);
      diffuseColor.rgb *= 1.0 - 0.2 * cloudShadow(vWorld.xz);
      totalEmissiveRadiance += poolLight;`)
    fragment = inject(fragment, 'normal_fragment_maps', /* glsl */ `
      vec2 slope = (texture2D(uNoise, vWorld.xz * 0.23).ba - 0.5) * 0.45 + (texture2D(uNoise, vWorld.xz * 0.71).ba - 0.5) * 0.4;
      slope *= mix(0.6, 2.6, smoothstep(0.3, 0.7, vBiome.w));
      normal = normalize(normal - (viewMatrix * vec4(slope.x, 0.0, slope.y, 0.0)).xyz);`)
    shader.fragmentShader = inject(fragment, 'opaque_fragment', PARCHMENT_OUTPUT)
  }
  return material
}

const TERRAIN_GLSL = /* glsl */ `
float cloudShadow(vec2 p) {
  return smoothstep(0.5, 0.78, texture2D(uNoise, p * 0.009 + vec2(uTime * 0.0011, uTime * 0.0004)).r);
}

vec3 paintLand(vec3 world, vec4 biome, float up, float bank) {
  vec2 p = world.xz;
  float h = world.y;
  float wash = texture2D(uNoise, p * 0.043).r;
  float blot = 0.62 * texture2D(uNoise, p * 0.137 + 0.37).r + 0.38 * texture2D(uNoise, mat2(0.6, 0.8, -0.8, 0.6) * p * 0.223).r;
  /* Two turned samples, so that the brush never shows its tile. */
  float dab = 0.5 * texture2D(uNoise, mat2(0.8, -0.6, 0.6, 0.8) * p * 0.47).r + 0.5 * texture2D(uNoise, mat2(0.28, 0.96, -0.96, 0.28) * p * 0.31 + 0.61).r;
  float grain = texture2D(uNoise, p * 0.31).g;
  float ragged = (blot - 0.5) * 0.7 + (dab - 0.5) * 0.35;

  vec3 grass = mix(${glslColor('#7d9a48')}, ${glslColor('#a3b75c')}, smoothstep(0.38, 0.6, wash + (blot - 0.5) * 0.4));
  grass = mix(grass, ${glslColor('#5f8444')}, 0.65 * smoothstep(0.54, 0.62, blot));
  grass = mix(grass, ${glslColor('#c4c56f')}, 0.4 * smoothstep(0.56, 0.64, dab));
  vec3 plains = mix(${glslColor('#cdb168')}, ${glslColor('#dfc986')}, smoothstep(0.4, 0.62, blot));
  plains = mix(plains, ${glslColor('#a9a357')}, 0.55 * smoothstep(0.55, 0.68, wash + (dab - 0.5) * 0.3));
  vec3 desert = mix(${glslColor('#e3c58a')}, ${glslColor('#efdaa8')}, smoothstep(0.4, 0.65, blot));
  desert = mix(desert, ${glslColor('#cf9f66')}, 0.4 * smoothstep(0.6, 0.72, wash));

  vec3 c = mix(grass, plains, smoothstep(0.38, 0.62, biome.x + ragged));
  c = mix(c, desert, smoothstep(0.38, 0.62, biome.y + ragged));
  c = mix(c, ${glslColor('#4f7040')}, 0.8 * smoothstep(0.35, 0.65, biome.z + ragged * 0.7));

  /* Farmland parcels around cities. */
  vec2 hex = hexOf(p);
  vec4 data = hexData(hex);
  if (data.b > 254.5) {
    /* Trodden earth and paving under a city. */
    float r = length(p - hexCenter(hex)) + (blot - 0.5) * 0.35;
    vec3 paving = mix(${glslColor('#c9b48c')}, ${glslColor('#ab9470')}, smoothstep(0.4, 0.62, dab));
    c = mix(c, paving, 0.9 * (1.0 - smoothstep(0.62, 0.9, r)));
  } else if (data.b > 0.5) {
    vec2 local = p - hexCenter(hex);
    float turn = data.b * 0.37;
    vec2 q = mat2(cos(turn), -sin(turn), sin(turn), cos(turn)) * local + 0.13;
    vec2 parcel = floor(q / vec2(0.52, 0.4));
    vec2 f = abs(fract(q / vec2(0.52, 0.4)) - 0.5);
    float kind = fract(sin(dot(parcel + hex * 7.0, vec2(12.99, 78.23))) * 4375.5);
    vec3 crop = kind < 0.35 ? ${glslColor('#d8b455')} : kind < 0.65 ? ${glslColor('#8fa04a')} : kind < 0.85 ? ${glslColor('#b98f52')} : ${glslColor('#c9c878')};
    float rows = smoothstep(-0.4, 0.4, sin((kind < 0.5 ? q.x : q.y) * 78.0));
    crop *= mix(1.0, 0.8 + 0.28 * rows, smoothstep(0.045, 0.014, uPixel));
    float hedge = smoothstep(0.45, 0.475, max(f.x, f.y));
    crop = mix(crop, ${glslColor('#5d7538')}, hedge * 0.85);
    float r = max(abs(local.x), abs(dot(local, vec2(0.5, 0.8660254))));
    r = max(r, abs(dot(local, vec2(-0.5, 0.8660254))));
    float field = (1.0 - smoothstep(0.62, 0.72, r + (blot - 0.5) * 0.3)) * smoothstep(0.1, 0.2, bank) * smoothstep(0.07, 0.11, h);
    c = mix(c, crop, field);
  }

  /* Slopes, bare rock and snow. */
  float steep = 1.0 - up;
  float height = h + (blot - 0.5) * 0.3 + (dab - 0.5) * 0.12;
  c = mix(c, ${glslColor('#a49a5c')}, 0.6 * smoothstep(0.26, 0.5, height) * (1.0 - biome.w));
  vec3 rock = mix(${glslColor('#7d6d63')}, ${glslColor('#ab9986')}, smoothstep(0.38, 0.62, blot + (dab - 0.5) * 0.6));
  rock = mix(rock, ${glslColor('#5a5262')}, 0.5 * smoothstep(0.54, 0.64, dab));
  rock *= 0.95 + 0.1 * smoothstep(0.3, 0.7, sin(h * 21.0 + blot * 16.0) * 0.5 + 0.5);
  float bare = smoothstep(0.4, 0.62, height * 0.55 + steep * 0.75 + (biome.w - 0.5) * 0.3) * smoothstep(0.1, 0.3, biome.w);
  c = mix(c, rock, bare);
  float snow = smoothstep(1.12, 1.24, height + (dab - 0.5) * 0.7 - steep * 0.25) * smoothstep(0.2, 0.5, biome.w);
  c = mix(c, ${glslColor('#f7f3ec')}, snow);

  /* Beaches, with a wet edge. */
  float sand = 1.0 - smoothstep(0.045, 0.085, h + (blot - 0.5) * 0.05);
  c = mix(c, mix(${glslColor('#ecd9a6')}, ${glslColor('#dcc48c')}, dab), sand * (1.0 - smoothstep(0.0, 0.3, 0.12 - bank)));
  c *= 1.0 - 0.22 * (1.0 - smoothstep(0.0, 0.02, h));

  /* Rivers. */
  float reach = bank + (dab - 0.5) * 0.05;
  c = mix(c, ${glslColor('#5c7d43')}, 0.6 * (1.0 - smoothstep(0.03, 0.24, reach)) * (1.0 - snow) * (1.0 - biome.y));
  c = mix(c, ${glslColor('#d9c78f')}, 0.8 * (1.0 - smoothstep(0.02, 0.06, reach)));
  float flow = texture2D(uNoise, p * 0.7 + vec2(0.0, -uTime * 0.05)).r;
  vec3 river = mix(${glslColor('#3f8f9c')}, ${glslColor('#6fb7b4')}, smoothstep(0.4, 0.7, flow));
  c = mix(c, river, 1.0 - smoothstep(-0.02, 0.012, reach));

  return c * (0.95 + 0.1 * grain);
}
`

export function createWaterMaterial(uniforms: WorldUniforms): Material {
  const material = new MeshLambertMaterial()
  material.onBeforeCompile = (shader) => {
    bindUniforms(shader, uniforms)
    shader.vertexShader = inject(
      shader.vertexShader.replace('void main() {', 'varying vec3 vWorld;\nvoid main() {'),
      'begin_vertex',
      'vec3 transformed = position;\nvWorld = (modelMatrix * vec4(position, 1.0)).xyz;',
    )
    let fragment = shader.fragmentShader.replace(
      'void main() {',
      `${WORLD_UNIFORMS_GLSL}
      ${GROUND_GLSL}
      varying vec3 vWorld;
      ${WATER_GLSL}
      void main() {
        vec2 region = regionAt(vWorld.xz);
        float known = knownAt(vWorld.xz);
        float unknown = unknownAt(vWorld.xz, known);
        vec3 poolLight = vec3(0.0);`,
    )
    fragment = inject(fragment, 'color_fragment', /* glsl */ `
      if (unknown < 1.0) {
        diffuseColor.rgb = paintWater(vWorld.xz, -region.x, poolLight);
        paintOverlays(diffuseColor.rgb, poolLight, vWorld.xz, 1.0);
        totalEmissiveRadiance += poolLight;
      }`)
    shader.fragmentShader = inject(fragment, 'opaque_fragment', PARCHMENT_OUTPUT)
  }
  return material
}

const WATER_GLSL = /* glsl */ `
vec3 paintWater(vec2 p, float depth, inout vec3 light) {
  float t = uTime;
  float broad = texture2D(uNoise, p * 0.04 + vec2(t * 0.0016, -t * 0.0009)).r;
  float ripple = texture2D(uNoise, p * 0.17 + vec2(-t * 0.006, t * 0.004)).r;
  float brush = texture2D(uNoise, p * vec2(0.1, 0.37) + vec2(t * 0.005, t * 0.002)).r;

  float tone = depth + (broad - 0.5) * 0.2 + (brush - 0.5) * 0.08;
  vec3 c = mix(${glslColor('#9ad3bd')}, ${glslColor('#58adab')}, smoothstep(0.0, 0.13, tone));
  c = mix(c, ${glslColor('#33839a')}, smoothstep(0.12, 0.3, tone));
  c = mix(c, ${glslColor('#235a7c')}, smoothstep(0.32, 0.75, tone));
  c *= 0.9 + 0.2 * smoothstep(0.38, 0.68, brush);

  float swell = (ripple - 0.5) * 0.06;
  float shore = 1.0 - smoothstep(0.008, 0.03, depth + swell);
  float phase = fract(depth * 8.0 + t * 0.07 + broad * 1.4);
  float crest = smoothstep(0.8, 0.93, phase) * (1.0 - smoothstep(0.95, 1.0, phase));
  crest *= (1.0 - smoothstep(0.05, 0.22, depth)) * smoothstep(0.38, 0.55, ripple);
  c = mix(c, ${glslColor('#f6f1dd')}, clamp(shore * 0.85 + crest * 0.6, 0.0, 1.0));

  float glint = texture2D(uNoise, p * vec2(0.5, 1.1) + vec2(t * 0.012, -t * 0.009)).r * texture2D(uNoise, p * vec2(0.63, 1.3) - vec2(t * 0.011, t * 0.007)).r;
  light += vec3(1.0, 0.88, 0.65) * smoothstep(0.44, 0.52, glint) * 0.22 * smoothstep(0.08, 0.02, uPixel);
  return c;
}
`

/** Trees and rocks: instanced, tinted per instance, and growing as their ground becomes known. */
export function createScatterMaterials(uniforms: WorldUniforms): { surface: Material; depth: Material } {
  const grow = /* glsl */ `
    vec3 transformed = position;
    #ifdef USE_INSTANCING
      vec2 root = instanceMatrix[3].xz;
      transformed *= 1.0 - smoothstep(0.05, 0.5, unknownAt(root, knownAt(root)));
    #endif`
  const surface = new MeshLambertMaterial({ vertexColors: true })
  const depth = new MeshDepthMaterial()
  for (const material of [surface, depth]) {
    material.onBeforeCompile = (shader) => {
      bindUniforms(shader, uniforms)
      shader.vertexShader = inject(shader.vertexShader.replace('void main() {', `${WORLD_UNIFORMS_GLSL}\nvoid main() {`), 'begin_vertex', grow)
    }
  }
  return { surface, depth }
}
