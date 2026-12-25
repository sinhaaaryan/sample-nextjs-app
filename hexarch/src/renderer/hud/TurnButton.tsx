import { useMemo } from 'react'
import { currentLoops, pressTurnButton, useRealm } from '../store'
import { turnButton } from './lib/loops'
import './turnbutton.css'

export function TurnButton() {
  const snapshot = useRealm((s) => s.snapshot)!
  const handled = useRealm((s) => s.handled)
  const focusedId = useRealm((s) => s.focused?.loop.id)
  const button = useMemo(() => turnButton(snapshot, currentLoops({ snapshot, handled }), focusedId), [snapshot, handled, focusedId])
  return (
    <button
      type="button" className="turn-button" data-tone={button.tone} data-region onClick={pressTurnButton}
      title={button.mode === 'end' ? 'Enter' : 'Enter. Shift+Enter ends the turn anyway.'}
    >
      <span className="turn-face">
        <span className="turn-label" key={button.label}>{button.label}</span>
        <span className="turn-detail ellipsis">{button.detail}</span>
      </span>
    </button>
  )
}
