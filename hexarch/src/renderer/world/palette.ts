import type { EngineId } from '@shared/types'

/** City banner colors, indexed by `City.color`. None of them reads as amber, which means "needs you". */
export const BANNER_COLORS: readonly string[] = [
  '#a8323e', // crimson
  '#2c5f9e', // lapis
  '#2f7d5b', // viridian
  '#6c4a96', // murex
  '#1f8a93', // teal
  '#b4527e', // madder rose
  '#4a5a78', // slate
  '#7a8c2e', // moss
  '#8a4b2d', // umber
  '#3d3f8f', // indigo
  '#c2607a', // coral pink
  '#5b7f86', // verdigris
]

export const bannerColor = (index: number): string =>
  BANNER_COLORS[((index % BANNER_COLORS.length) + BANNER_COLORS.length) % BANNER_COLORS.length]!

/** Same values as the CSS tokens in theme.css; WebGL cannot read those. */
export const ENGINE_COLORS: Record<EngineId, string> = {
  claude: '#d97757',
  codex: '#8fa8ff',
  sim: '#a99bb8',
}

export const NEEDS = '#f2a93b'
export const LOOK = '#8fb8d6'

export const HAZE = '#e9dcbc'

function channelToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
}

export function hexToRgb(color: string): [number, number, number] {
  const n = Number.parseInt(color.slice(1), 16)
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}

/** An sRGB hex color as a linear GLSL constant. */
export function glslColor(color: string): string {
  const [r, g, b] = hexToRgb(color).map((c) => channelToLinear(c / 255).toFixed(5))
  return `vec3(${r}, ${g}, ${b})`
}
