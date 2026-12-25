import { describe, expect, it } from 'vitest'
import { anchoredScroll, isAtBottom, layoutRows, rowAt, totalHeight, visibleRange } from './windowing'

const rows = layoutRows(5, (i) => (i + 1) * 10) // tops at 0 10 30 60 100, ends at 150

describe('windowing', () => {
  it('finds the row at a position', () => {
    expect(totalHeight(rows)).toBe(150)
    expect([0, 9, 10, 59, 60, 149, 999, -5].map((y) => rowAt(rows, y))).toEqual([0, 0, 1, 2, 3, 4, 4, 0])
  })
  it('renders what is in view and a margin around it', () => {
    expect(visibleRange(rows, 35, 20, 0)).toEqual({ start: 2, end: 3 })
    expect(visibleRange(rows, 35, 20, 30)).toEqual({ start: 0, end: 4 })
    expect(visibleRange(layoutRows(0, () => 1), 0, 100, 50)).toEqual({ start: 0, end: 0 })
  })
  it('renders few rows of a very long list', () => {
    const { start, end } = visibleRange(layoutRows(50_000, () => 30), 700_000, 900, 400)
    expect(end - start).toBeLessThan(65)
  })
  it('sticks to the end only when already there', () => {
    expect(isAtBottom(50, 100, 150)).toBe(true)
    expect(isAtBottom(20, 100, 150)).toBe(true)
    expect(isAtBottom(0, 100, 150)).toBe(false)
  })
  it('keeps the top row in place when heights above it change', () => {
    const taller = layoutRows(5, (i) => (i + 1) * 10 + (i === 0 ? 7 : 0))
    expect(anchoredScroll(rows, taller, 35, (i) => i)).toBe(42)
  })
  it('keeps it in place when rows come in above, and gives up when it is gone', () => {
    const more = layoutRows(6, (i) => (i === 0 ? 25 : i * 10))
    expect(anchoredScroll(rows, more, 35, (i) => i + 1)).toBe(60)
    expect(anchoredScroll(rows, more, 35, () => -1)).toBe(35)
  })
})
