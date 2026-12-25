/**
 * Decides which labels show and how much each says. Greedy by priority: a label takes the most detailed
 * form that does not cover a more important one. Movable labels look for room nearby before giving up, and
 * pinned ones are never dropped at all.
 */
export interface LabelBox {
  id: string
  /** Bottom center of the label, in pixels. */
  x: number
  y: number
  priority: number
  /** Width and height of each form, most detailed first. Only forms acceptable at this zoom are listed. */
  forms: readonly { width: number; height: number }[]
  pinned: boolean
  movable: boolean
  /** Form shown until now; keeping it is preferred, so that labels do not flicker while the map moves. */
  current?: number
}

export interface LabelSpot {
  /** Index into `forms`; -1 when hidden. */
  form: number
  dx: number
  dy: number
}

interface Rect {
  left: number
  top: number
  right: number
  bottom: number
}

const GAP = 3
/** Where a label may go when its own place is taken, in label sizes. */
const ESCAPES: readonly (readonly [number, number])[] = [
  [0, 0], [0, -1], [0.6, -0.6], [-0.6, -0.6], [1, 0], [-1, 0], [0, -2], [0.8, 1], [-0.8, 1], [1, -1.4], [-1, -1.4], [0, 1.2], [0, -3], [1, -2.4], [-1, -2.4],
]
/** Going up keeps a label over its owner; going aside puts it over someone else. Saying less beats both. */
const strain = (form: number, [ex, ey]: readonly [number, number]): number => form * 0.55 + Math.abs(ex) * 1.3 + (ey < 0 ? -ey * 0.5 : ey * 1.2)

export function layoutLabels(labels: readonly LabelBox[]): Map<string, LabelSpot> {
  const placed: Rect[] = []
  const out = new Map<string, LabelSpot>()
  const order = [...labels].sort((a, b) => b.priority - a.priority || Number(b.pinned) - Number(a.pinned) || (a.id < b.id ? -1 : 1))

  for (const label of order) {
    const spot = label.pinned || label.movable ? placeNearby(label, placed) : placeHere(label, placed)
    out.set(label.id, spot)
    if (spot.form >= 0) placed.push(rectOf(label, spot))
  }
  return out
}

function rectOf(label: LabelBox, { form, dx, dy }: LabelSpot, slack = 0): Rect {
  const { width, height } = label.forms[form]!
  const x = label.x + dx
  const bottom = label.y + dy
  return { left: x - width / 2 - slack, right: x + width / 2 + slack, top: bottom - height - slack, bottom: bottom + slack }
}

function overlap(a: Rect, b: Rect): number {
  const w = Math.min(a.right, b.right) - Math.max(a.left, b.left) + GAP
  const h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) + GAP
  return w > 0 && h > 0 ? w * h : 0
}

const collides = (r: Rect, placed: readonly Rect[]): boolean => placed.some((p) => overlap(r, p) > 0)

function placeHere(label: LabelBox, placed: readonly Rect[]): LabelSpot {
  for (let form = 0; form < label.forms.length; form++) {
    const spot = { form, dx: 0, dy: 0 }
    // A form other than the current one must fit with room to spare before it is worth switching.
    const slack = label.current === undefined || form >= label.current && label.current >= 0 ? 0 : 5
    if (!collides(rectOf(label, spot, slack), placed)) return spot
  }
  return { form: -1, dx: 0, dy: 0 }
}

function placeNearby(label: LabelBox, placed: readonly Rect[]): LabelSpot {
  const options = label.forms
    .flatMap((_, form) => ESCAPES.map((escape) => ({ form, escape, strain: strain(form, escape) })))
    .sort((a, b) => a.strain - b.strain)
  let best: LabelSpot | undefined
  let least = Infinity
  for (const { form, escape: [ex, ey] } of options) {
    const { width, height } = label.forms[form]!
    const spot = { form, dx: ex * (width + GAP), dy: ey * (height + GAP) }
    const rect = rectOf(label, spot)
    const covered = placed.reduce((sum, p) => sum + overlap(rect, p), 0)
    if (covered === 0) return spot
    if (covered < least) {
      least = covered
      best = spot
    }
  }
  return label.pinned && best ? best : { form: -1, dx: 0, dy: 0 }
}
