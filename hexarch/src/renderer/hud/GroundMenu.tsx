import { hexDistance } from '@shared/hex'
import { useEffect, useRef } from 'react'
import { openPanel, useRealm } from '../store'
import { Icon } from './ui/Icon'

/** Right-click on open ground. */
export function GroundMenu() {
  const menu = useRealm((s) => s.groundMenu)
  const cities = useRealm((s) => s.snapshot?.cities)
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!menu) return
    ref.current?.querySelector('button')?.focus()
    const close = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) useRealm.setState({ groundMenu: null })
    }
    addEventListener('pointerdown', close)
    return () => removeEventListener('pointerdown', close)
  }, [menu])
  if (!menu) return null
  const nearest = cities?.toSorted((a, b) => hexDistance(a.hex, menu.hex) - hexDistance(b.hex, menu.hex))[0]
  return (
    <div className="popup ground-menu" role="menu" aria-label="Here" ref={ref} style={{ left: Math.min(menu.x, innerWidth - 230), top: Math.min(menu.y - 42, innerHeight - 140) }}>
      <button type="button" role="menuitem" className="popup-item" onClick={() => openPanel({ kind: 'new-unit', cityId: nearest?.id, hex: menu.hex })}>
        <Icon name="plus" size={16} /> New unit here
      </button>
      <button type="button" role="menuitem" className="popup-item" onClick={() => openPanel({ kind: 'found-city', hex: menu.hex })}>
        <Icon name="city" size={16} /> Found a city here
      </button>
    </div>
  )
}
