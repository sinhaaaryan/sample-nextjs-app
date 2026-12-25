/**
 * Variable-height windowing: only the rows near the viewport are in the DOM. Heights are measured
 * once rendered and estimated until then.
 */

export interface Layout {
  /** offsets[i] is the top of row i; one extra entry holds the total height. */
  offsets: Float64Array
}

export function layoutRows(count: number, heightAt: (index: number) => number): Layout {
  const offsets = new Float64Array(count + 1)
  for (let i = 0; i < count; i++) offsets[i + 1] = offsets[i]! + heightAt(i)
  return { offsets }
}

export const totalHeight = ({ offsets }: Layout): number => offsets[offsets.length - 1] ?? 0

/** Index of the row containing `y`, clamped to the list. */
export function rowAt({ offsets }: Layout, y: number): number {
  let low = 0
  let high = Math.max(0, offsets.length - 2)
  while (low < high) {
    const mid = (low + high + 1) >> 1
    if (offsets[mid]! <= y) low = mid
    else high = mid - 1
  }
  return low
}

/** Rows to render, end exclusive. */
export function visibleRange(layout: Layout, scrollTop: number, viewport: number, overscan: number): { start: number; end: number } {
  const count = layout.offsets.length - 1
  if (count <= 0) return { start: 0, end: 0 }
  return {
    start: rowAt(layout, Math.max(0, scrollTop - overscan)),
    end: Math.min(count, rowAt(layout, scrollTop + viewport + overscan) + 1),
  }
}

/** Close enough to the end that new content should keep it there. */
export const isAtBottom = (scrollTop: number, viewport: number, total: number, slack = 32): boolean =>
  total - viewport - scrollTop <= slack

/**
 * The scroll position that keeps the row at the top of the viewport where it is after heights
 * above it changed. `keyAt`/`indexOf` identify rows, because rows may also have been inserted.
 */
export function anchoredScroll(before: Layout, after: Layout, scrollTop: number, newIndexOf: (oldIndex: number) => number): number {
  if (before.offsets.length < 2) return scrollTop
  const index = rowAt(before, scrollTop)
  const next = newIndexOf(index)
  if (next < 0) return scrollTop
  return after.offsets[next]! + (scrollTop - before.offsets[index]!)
}
