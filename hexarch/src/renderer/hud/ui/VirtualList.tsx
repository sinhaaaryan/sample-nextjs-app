import { useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, type ReactNode } from 'react'
import { anchoredScroll, isAtBottom, layoutRows, totalHeight, visibleRange, type Layout } from '../lib/windowing'
import { Icon } from './Icon'

interface VirtualListProps<T extends { key: string }> {
  rows: T[]
  estimate(row: T): number
  render(row: T): ReactNode
  label: string
}

const OVERSCAN = 500

/**
 * A list that follows its end while the reader is there, and otherwise keeps what they are reading
 * where it is, whatever is added or resized around it.
 */
export function VirtualList<T extends { key: string }>({ rows, estimate, render, label }: VirtualListProps<T>) {
  const scroller = useRef<HTMLDivElement>(null)
  const heights = useRef(new Map<string, number>())
  const following = useRef(true)
  const lastTop = useRef(0)
  const [away, setAway] = useState(false)
  const [view, setView] = useState({ top: 0, height: 600 })
  const [measured, remeasure] = useReducer((n: number) => n + 1, 0)

  const layout = useMemo(
    () => layoutRows(rows.length, (i) => heights.current.get(rows[i]!.key) ?? estimate(rows[i]!)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rows, measured],
  )
  const total = totalHeight(layout)

  const [observer] = useState(() => new ResizeObserver((entries) => {
    let changed = false
    for (const { target } of entries) {
      const el = target as HTMLElement
      const key = el.dataset.key
      if (!key || !el.isConnected || heights.current.get(key) === el.offsetHeight) continue
      heights.current.set(key, el.offsetHeight)
      changed = true
    }
    if (changed) remeasure()
  }))

  const previous = useRef<{ layout: Layout; rows: T[] }>({ layout, rows })
  useLayoutEffect(() => {
    const el = scroller.current!
    const before = previous.current
    previous.current = { layout, rows }
    if (following.current) el.scrollTop = total
    else if (before.layout !== layout) {
      const top = anchoredScroll(before.layout, layout, el.scrollTop, (old) => {
        const key = before.rows[old]?.key
        // Rows are nearly always only added at the end.
        return rows[old]?.key === key ? old : rows.findIndex((r) => r.key === key)
      })
      if (Math.abs(top - el.scrollTop) >= 1) el.scrollTop = top
    }
    lastTop.current = el.scrollTop
  }, [layout, rows, total])

  useEffect(() => {
    const el = scroller.current!
    const size = new ResizeObserver(() => {
      setView({ top: el.scrollTop, height: el.clientHeight })
      if (following.current) el.scrollTop = el.scrollHeight
      lastTop.current = el.scrollTop
    })
    size.observe(el)
    return () => size.disconnect()
  }, [])

  const onScroll = () => {
    const el = scroller.current!
    // Content growing below fires no scroll, but a late event for our own scrolling can find the
    // end already further away. Only moving up means the reader has left it.
    if (isAtBottom(el.scrollTop, el.clientHeight, el.scrollHeight)) following.current = true
    else if (el.scrollTop < lastTop.current - 1) following.current = false
    lastTop.current = el.scrollTop
    setAway(!following.current)
    setView({ top: el.scrollTop, height: el.clientHeight })
  }

  const { start, end } = visibleRange(layout, following.current ? Math.max(0, total - view.height) : view.top, view.height, OVERSCAN)
  return (
    <div className="virtual">
      <div className="virtual-scroll" ref={scroller} onScroll={onScroll} role="log" aria-label={label} tabIndex={0}>
        <div className="virtual-space" style={{ height: total }}>
          {rows.slice(start, end).map((row, i) => (
            <Measured key={row.key} rowKey={row.key} top={layout.offsets[start + i]!} observer={observer}>{render(row)}</Measured>
          ))}
        </div>
      </div>
      {away && (
        <button type="button" className="btn to-latest" onClick={() => { following.current = true; setAway(false); scroller.current!.scrollTop = total }}>
          Latest <Icon name="chevron" size={14} />
        </button>
      )}
    </div>
  )
}

function Measured({ rowKey, top, observer, children }: { rowKey: string; top: number; observer: ResizeObserver; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = ref.current!
    observer.observe(el)
    return () => observer.unobserve(el)
  }, [observer])
  return <div ref={ref} data-key={rowKey} className="virtual-row" style={{ transform: `translateY(${top}px)` }}>{children}</div>
}
