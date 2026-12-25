import type { EngineId } from '@shared/types'
import {
  BoxGeometry, ConeGeometry, CylinderGeometry, LatheGeometry, SphereGeometry, TorusGeometry, Vector2, type BufferGeometry,
} from 'three'
import { merge, part, place } from './geometry'
import { ENGINE_COLORS } from './palette'

/**
 * Units as carved, painted gaming pieces on a round base. What tells engines apart is the outline: a wide
 * robe, a pointed hat and a tall staff for Claude; a broad, squat suit of armour with a hammer for Codex;
 * a wind-up automaton for the simulator.
 *
 * Marks: x moves with the tool, y takes the city's banner color, z glows while the unit is awake.
 */

const TOOL: [number, number, number] = [1, 0, 0]
const CLOTH: [number, number, number] = [0, 1, 0]
const GLOW: [number, number, number] = [0, 0, 1]
const TOOL_GLOW: [number, number, number] = [1, 0, 1]

/** Top of the base; everything above it sways and leans. */
export const BASE_HEIGHT = 0.085

const lathe = (points: [number, number][], segments = 15): BufferGeometry =>
  new LatheGeometry(points.map(([r, y]) => new Vector2(r, y)), segments)

function base(color: string): BufferGeometry[] {
  return [
    part(lathe([[0.355, -0.05], [0.355, 0.025], [0.335, 0.045]], 22), '#3a2a20'),
    part(lathe([[0.34, 0.042], [0.345, 0.062], [0.32, 0.078], [0.285, 0.078]], 22), color),
    part(lathe([[0.285, 0.076], [0.27, BASE_HEIGHT], [0, BASE_HEIGHT]], 22), '#5b4433'),
  ]
}

const cylinder = (top: number, bottom: number, height: number, p: Parameters<typeof place>[1], sides = 10): BufferGeometry =>
  place(new CylinderGeometry(top, bottom, height, sides), p)

const box = (w: number, h: number, d: number, p: Parameters<typeof place>[1]): BufferGeometry => place(new BoxGeometry(w, h, d), p)

const ball = (r: number, p: Parameters<typeof place>[1], segments = 12): BufferGeometry =>
  place(new SphereGeometry(r, segments, Math.round(segments * 0.6)), p)

function scholar(): BufferGeometry {
  const robe = '#c4623f'
  const deep = '#8f412b'
  const cream = '#f3e6c9'
  return merge([
    ...base(ENGINE_COLORS.claude),
    part(lathe([[0.235, 0.085], [0.24, 0.12], [0.2, 0.24], [0.16, 0.38], [0.135, 0.5], [0.15, 0.6], [0.1, 0.67], [0, 0.69]]), robe, { ground: 0.35, height: 0.32 }),
    part(lathe([[0.243, 0.088], [0.25, 0.112], [0.236, 0.142]]), cream),
    part(box(0.05, 0.42, 0.03, { y: 0.33, z: 0.172, rx: -0.2 }), cream),
    // Mantle over the shoulders, in the city's color.
    part(lathe([[0.215, 0.49], [0.2, 0.56], [0.14, 0.655], [0.07, 0.69]]), '#ffffff', { marks: CLOTH }),
    part(ball(0.088, { y: 0.745, z: 0.012 }), '#e9c39c'),
    part(place(new ConeGeometry(0.078, 0.23, 9), { y: 0.62, z: 0.105, rx: Math.PI - 0.22, sz: 0.55 }), cream),
    part(lathe([[0.215, 0.775], [0.21, 0.79], [0.1, 0.815], [0.088, 0.86], [0.05, 0.98], [0, 1.07]]), deep),
    part(lathe([[0.215, 0.775], [0.1, 0.785], [0, 0.785]]), '#6d2f20'),
    part(lathe([[0.108, 0.812], [0.104, 0.845], [0.09, 0.85]]), '#e8b95c'),
    // Sleeves, the left one carrying an open book.
    part(cylinder(0.05, 0.075, 0.2, { x: 0.2, y: 0.5, z: 0.06, rz: 0.75, rx: -0.4 }), robe),
    part(cylinder(0.05, 0.075, 0.2, { x: -0.18, y: 0.48, z: 0.08, rz: -0.7, rx: -0.7 }), robe),
    part(box(0.12, 0.018, 0.13, { x: -0.25, y: 0.45, z: 0.19, rz: 0.2, rx: 0.35 }), cream),
    part(box(0.12, 0.018, 0.13, { x: -0.14, y: 0.45, z: 0.2, rz: -0.2, rx: 0.35 }), cream),
    part(cylinder(0.017, 0.02, 0.98, { x: 0.29, y: 0.58, z: 0.12 }, 8), '#7a5733', { marks: TOOL }),
    part(place(new TorusGeometry(0.066, 0.017, 6, 14, Math.PI * 1.5), { x: 0.29, y: 1.13, z: 0.12, rz: -Math.PI / 4 }), '#e0b24c', { marks: TOOL }),
    part(ball(0.05, { x: 0.29, y: 1.13, z: 0.12 }, 12), '#ffe2a8', { marks: TOOL_GLOW }),
  ])
}

function engineer(): BufferGeometry {
  const steel = '#a9b8da'
  const dark = '#4a5678'
  const brass = '#d8b05a'
  const pauldron = (side: number): BufferGeometry[] => [
    part(ball(0.125, { x: side * 0.225, y: 0.585, sy: 0.78 }), steel),
    part(place(new TorusGeometry(0.115, 0.016, 5, 16), { x: side * 0.232, y: 0.562, rx: Math.PI / 2 }), brass),
  ]
  const leg = (side: number): BufferGeometry[] => [
    part(cylinder(0.078, 0.088, 0.22, { x: side * 0.1, y: 0.2 }), dark, { ground: 0.3, height: 0.25 }),
    part(box(0.15, 0.075, 0.21, { x: side * 0.105, y: 0.122, z: 0.03 }), steel, { ground: 0.25, height: 0.2 }),
  ]
  return merge([
    ...base(ENGINE_COLORS.codex),
    ...leg(1),
    ...leg(-1),
    part(place(lathe([[0.13, 0.28], [0.165, 0.34], [0.205, 0.48], [0.185, 0.6], [0.1, 0.665], [0, 0.67]]), { sz: 0.82 }), steel, { ground: 0.25, height: 0.5 }),
    part(place(new TorusGeometry(0.15, 0.024, 6, 18), { y: 0.32, rx: Math.PI / 2, sz: 0.85 }), brass),
    // Tabard, in the city's color.
    part(box(0.17, 0.33, 0.02, { y: 0.38, z: 0.168, rx: 0.06 }), '#ffffff', { marks: CLOTH }),
    ...pauldron(1),
    ...pauldron(-1),
    // Great helm: a drum with a domed top and a lit visor.
    part(cylinder(0.118, 0.108, 0.15, { y: 0.735 }, 14), steel),
    part(ball(0.118, { y: 0.805, sy: 0.62 }), steel),
    part(box(0.17, 0.034, 0.05, { y: 0.755, z: 0.098 }), '#1b2338'),
    part(box(0.13, 0.018, 0.02, { y: 0.755, z: 0.12 }), '#bcd0ff', { marks: GLOW }),
    part(box(0.03, 0.075, 0.2, { y: 0.875, z: -0.005 }), ENGINE_COLORS.codex),
    // Boiler on the back.
    part(cylinder(0.095, 0.095, 0.27, { y: 0.51, z: -0.2 }), dark),
    part(cylinder(0.026, 0.026, 0.24, { x: 0.075, y: 0.72, z: -0.21 }, 7), brass),
    part(cylinder(0.026, 0.026, 0.24, { x: -0.075, y: 0.72, z: -0.21 }, 7), brass),
    part(cylinder(0.05, 0.058, 0.24, { x: -0.275, y: 0.43, z: 0.03, rz: -0.12 }), dark),
    part(ball(0.064, { x: -0.29, y: 0.3, z: 0.05 }, 10), steel),
    // Hammer arm: the whole of it swings from the shoulder.
    part(cylinder(0.05, 0.058, 0.22, { x: 0.275, y: 0.49, z: 0.09, rx: -0.9 }), dark, { marks: TOOL }),
    part(ball(0.062, { x: 0.285, y: 0.43, z: 0.19 }, 10), steel, { marks: TOOL }),
    part(cylinder(0.02, 0.02, 0.62, { x: 0.29, y: 0.6, z: 0.2 }, 8), '#6b4a2e', { marks: TOOL }),
    part(box(0.13, 0.135, 0.26, { x: 0.29, y: 0.92, z: 0.2 }), dark, { marks: TOOL }),
    part(box(0.145, 0.15, 0.05, { x: 0.29, y: 0.92, z: 0.3 }), brass, { marks: TOOL }),
  ])
}

function automaton(): BufferGeometry {
  const lilac = '#b3a4c6'
  const plum = '#5f5274'
  const brass = '#d8b05a'
  return merge([
    ...base(ENGINE_COLORS.sim),
    part(lathe([[0.2, 0.085], [0.205, 0.13], [0.12, 0.2], [0.1, 0.26], [0.17, 0.34], [0.19, 0.46], [0.15, 0.58], [0.06, 0.63], [0, 0.63]]), lilac, { ground: 0.35, height: 0.3 }),
    part(lathe([[0.196, 0.4], [0.202, 0.44], [0.19, 0.48]]), '#ffffff', { marks: CLOTH }),
    part(ball(0.135, { y: 0.745 }), lilac),
    part(place(new TorusGeometry(0.058, 0.018, 6, 16), { y: 0.755, z: 0.118 }), brass),
    part(ball(0.047, { y: 0.755, z: 0.112 }, 10), '#e9dcff', { marks: GLOW }),
    part(cylinder(0.008, 0.008, 0.13, { y: 0.92 }, 5), brass),
    part(ball(0.026, { y: 0.99 }, 8), brass),
    part(cylinder(0.034, 0.034, 0.17, { x: 0.215, y: 0.45, z: 0.02, rz: 0.35 }), plum),
    part(cylinder(0.034, 0.034, 0.17, { x: -0.215, y: 0.45, z: 0.02, rz: -0.35 }), plum),
    // Winding key, held out to the side so that it reads from the front.
    part(cylinder(0.014, 0.014, 0.14, { x: 0.12, y: 0.62, z: -0.12, rz: -0.9 }, 6), brass, { marks: TOOL }),
    part(place(new TorusGeometry(0.052, 0.016, 6, 12), { x: 0.215, y: 0.69, z: -0.12 }), brass, { marks: TOOL }),
    part(place(new TorusGeometry(0.052, 0.016, 6, 12), { x: 0.27, y: 0.77, z: -0.12 }), brass, { marks: TOOL }),
  ])
}

/** A pawn, tinted per instance in its unit's engine color. */
export function escortFigure(): BufferGeometry {
  return merge([
    part(lathe([[0.14, -0.04], [0.14, 0.025], [0.115, 0.045], [0, 0.045]], 14), '#4a382b'),
    part(lathe([[0.1, 0.045], [0.095, 0.08], [0.05, 0.17], [0.045, 0.22], [0.072, 0.235], [0.03, 0.25]], 12), '#ffffff', { ground: 0.3, height: 0.14, marks: CLOTH }),
    part(ball(0.066, { y: 0.29 }, 10), '#ffffff', { marks: CLOTH }),
  ])
}

export const FIGURES: Record<EngineId, () => BufferGeometry> = { claude: scholar, codex: engineer, sim: automaton }
export const ENGINES = Object.keys(FIGURES) as EngineId[]
