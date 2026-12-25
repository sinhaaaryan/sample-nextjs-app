import { useEffect, useRef, type ReactNode } from 'react'
import { closePanel } from '../../store'
import { Icon } from './Icon'
import './screen.css'

interface ScreenProps {
  title: string
  subtitle?: ReactNode
  size?: 'small' | 'medium' | 'wide' | 'large' | 'full'
  /** Controls beside the title. */
  tools?: ReactNode
  footer?: ReactNode
  onClose?: () => void
  children: ReactNode
}

/** A panel over the map. What lies behind it is inert, which is what keeps the focus inside. */
export function Screen({ title, subtitle, size = 'medium', tools, footer, onClose = closePanel, children }: ScreenProps) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const before = document.activeElement
    const root = ref.current
    if (root && !root.contains(document.activeElement)) (root.querySelector<HTMLElement>('[data-autofocus]') ?? root).focus()
    return () => {
      if (before instanceof HTMLElement && before.isConnected && before !== document.body) before.focus()
    }
  }, [])
  return (
    <div className="screen-backdrop" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`screen frame screen-${size}`} role="dialog" aria-label={title} tabIndex={-1} ref={ref}>
        <header className="screen-head">
          <h2 className="caps">{title}</h2>
          {subtitle && <div className="screen-subtitle ellipsis">{subtitle}</div>}
          <div className="grow" />
          {tools}
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close" title="Close (Esc)">
            <Icon name="close" />
          </button>
        </header>
        <hr className="rule" />
        <div className="screen-body">{children}</div>
        {footer && <footer className="screen-foot">{footer}</footer>}
      </div>
    </div>
  )
}
