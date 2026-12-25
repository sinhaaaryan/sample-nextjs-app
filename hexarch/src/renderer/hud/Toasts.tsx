import { dismissToast, selectUnit, useRealm } from '../store'
import './toasts.css'
import { Icon } from './ui/Icon'

export function Toasts() {
  const toasts = useRealm((s) => s.toasts)
  return (
    <div className="toasts" role="log" aria-live="polite" aria-label="Messages">
      {toasts.map((t) => (
        <div key={t.id} className="toast" data-level={t.level} role={t.level === 'error' ? 'alert' : undefined}>
          {t.unitId ? (
            <button type="button" className="toast-text" onClick={() => selectUnit(t.unitId!, { fly: true })}>{t.text}</button>
          ) : (
            <span className="toast-text selectable">{t.text}</span>
          )}
          <button type="button" className="icon-btn" aria-label="Dismiss" onClick={() => dismissToast(t.id)}><Icon name="close" size={13} /></button>
        </div>
      ))}
    </div>
  )
}
