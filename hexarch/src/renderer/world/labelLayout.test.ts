import { describe, expect, it } from 'vitest'
import { layoutLabels, type LabelBox, type LabelSpot } from './labelLayout'
import { mulberry32 } from './random'

const FORMS = [{ width: 160, height: 40 }, { width: 90, height: 28 }, { width: 26, height: 28 }]

const label = (id: string, x: number, y: number, more: Partial<LabelBox> = {}): LabelBox => ({
  id, x, y, priority: 0, forms: FORMS, pinned: false, movable: false, ...more,
})

const rect = (l: LabelBox, s: LabelSpot) => {
  const { width, height } = l.forms[s.form]!
  return { left: l.x + s.dx - width / 2, right: l.x + s.dx + width / 2, top: l.y + s.dy - height, bottom: l.y + s.dy }
}

const overlaps = (labels: LabelBox[], spots: Map<string, LabelSpot>): number => {
  const shown = labels.filter((l) => spots.get(l.id)!.form >= 0).map((l) => rect(l, spots.get(l.id)!))
  let n = 0
  shown.forEach((a, i) => shown.slice(i + 1).forEach((b) => {
    if (a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom) n++
  }))
  return n
}

const crowd = (n: number, more: (i: number) => Partial<LabelBox>): LabelBox[] => {
  const random = mulberry32(5)
  return Array.from({ length: n }, (_, i) => label(`l${i}`, random() * 1200, random() * 700, more(i)))
}

describe('layoutLabels', () => {
  it('shows everything in full when there is room', () => {
    const spots = layoutLabels([label('a', 100, 100), label('b', 400, 100)])
    expect([...spots.values()]).toEqual([{ form: 0, dx: 0, dy: 0 }, { form: 0, dx: 0, dy: 0 }])
  })

  it('shortens the less important label first, then drops it', () => {
    const near = layoutLabels([label('low', 220, 100), label('high', 100, 100, { priority: 5 })])
    expect(near.get('high')!.form).toBe(0)
    expect(near.get('low')!.form).toBe(2)
    const same = layoutLabels([label('low', 100, 100), label('high', 100, 100, { priority: 5 })])
    expect(same.get('low')!.form).toBe(-1)
  })

  it('never overlaps labels that may be dropped', () => {
    const labels = crowd(150, (i) => ({ priority: i % 4, movable: i % 10 === 0 }))
    expect(overlaps(labels, layoutLabels(labels))).toBe(0)
  })

  it('never drops a pinned label, even in a crowd or a pile', () => {
    const labels = crowd(160, (i) => ({ pinned: i % 8 === 0, priority: i % 8 === 0 ? 100 : 0 }))
    const spots = layoutLabels(labels)
    for (const l of labels) if (l.pinned) expect(spots.get(l.id)!.form).toBeGreaterThanOrEqual(0)

    const pile = Array.from({ length: 40 }, (_, i) => label(`p${i}`, 300, 300, { pinned: true }))
    for (const spot of layoutLabels(pile).values()) expect(spot.form).toBeGreaterThanOrEqual(0)
  })

  it('moves pinned labels apart while there is room nearby', () => {
    const labels = Array.from({ length: 6 }, (_, i) => label(`p${i}`, 300, 300, { pinned: true }))
    expect(overlaps(labels, layoutLabels(labels))).toBe(0)
  })

  it('does not depend on input order', () => {
    const labels = crowd(60, (i) => ({ priority: i % 3 }))
    const a = layoutLabels(labels)
    const b = layoutLabels([...labels].reverse())
    for (const l of labels) expect(b.get(l.id)).toEqual(a.get(l.id))
  })

  it('keeps the current form until a longer one fits comfortably', () => {
    // `low` in full would clear `high` by exactly the minimum gap.
    const at = (current?: number): number => layoutLabels([label('high', 100, 100, { priority: 5 }), label('low', 264, 100, { current })]).get('low')!.form
    expect(at(0)).toBe(0)
    expect(at(1)).toBe(1)
  })
})
