import { useEffect } from 'react'
import { back, endTurn, isArmed, nextLoop, openConversation, openPalette, openPanel, pressTurnButton, services, togglePanel, useRealm } from '../store'
import { cardKeys } from './card/keys'
import { isControl, isEmpty, isTyping, shortcutFor, type Shortcut } from './lib/shortcuts'

/** The one place that listens for keys. What each means is decided in lib/shortcuts. */
export function useShortcuts(): void {
  useEffect(() => {
    let talking = false

    const down = (e: KeyboardEvent) => {
      // The key repeats while it is held, which must not type anything.
      if (talking && e.key === ' ') return e.preventDefault()
      const target = e.target instanceof HTMLElement ? e.target : null
      // A terminal needs every key, Esc included. Shift+Esc gets out.
      if (target?.closest('.xterm') && !(e.key === 'Escape' && e.shiftKey)) return
      const { panel, dialog, focused } = useRealm.getState()
      const shortcut = shortcutFor(e, {
        typing: isTyping(target),
        empty: !!target && isEmpty(target),
        onControl: isControl(target),
        modal: !!panel || !!dialog,
        card: !!focused,
      })
      if (shortcut === null || e.defaultPrevented) return
      // A confirmation is answered before anything else happens.
      if (dialog && shortcut !== 'back') return
      e.preventDefault()
      if (shortcut === 'talk') {
        talking = true
        services.voice?.press()
      } else run(shortcut)
    }

    const up = (e: KeyboardEvent) => {
      if (e.key !== ' ' || !talking) return
      talking = false
      services.voice?.release()
    }

    // Letting go of Space in another window never reaches us.
    const blur = () => {
      if (!talking) return
      talking = false
      services.voice?.cancel()
    }

    addEventListener('keydown', down)
    addEventListener('keyup', up)
    addEventListener('blur', blur)
    return () => {
      removeEventListener('keydown', down)
      removeEventListener('keyup', up)
      removeEventListener('blur', blur)
    }
  }, [])
}

function run(shortcut: Exclude<Shortcut, 'talk'>): void {
  if (typeof shortcut === 'object') {
    if (isArmed(useRealm.getState().focused)) cardKeys.current?.pick(shortcut.pick)
    return
  }
  switch (shortcut) {
    case 'next-loop': return nextLoop()
    case 'previous-loop': return nextLoop(-1)
    case 'press-turn': return void (cardKeys.current?.enter?.() || pressTurnButton())
    case 'end-turn': return endTurn()
    case 'back': return back()
    case 'overview': return togglePanel({ kind: 'overview' })
    case 'ledger': return togglePanel({ kind: 'ledger' })
    case 'settings': return togglePanel({ kind: 'settings' })
    case 'shortcuts': return togglePanel({ kind: 'shortcuts' })
    case 'new-unit': {
      const { snapshot, selectedCityId, selectedUnitId } = useRealm.getState()
      return openPanel({ kind: 'new-unit', cityId: selectedCityId ?? snapshot?.units.find((u) => u.id === selectedUnitId)?.cityId })
    }
    case 'palette': return openPalette()
    case 'focus-command':
      useRealm.setState({ panel: null })
      // The bar is inert until the panel has gone.
      return void requestAnimationFrame(() => document.querySelector<HTMLElement>('.command-bar textarea')?.focus())
    case 'snooze': return useRealm.setState({ snoozing: true })
    case 'reply': return cardKeys.current?.reply()
    case 'details': return cardKeys.current?.details?.()
    case 'conversation': {
      const { dock } = useRealm.getState()
      return dock ? useRealm.setState({ dock: false }) : openConversation()
    }
    case 'frame-all': return services.world?.frameAll()
    case 'next-region': return nextRegion()
  }
}

/** F6 moves between panels, since Tab belongs to the loops. Inside one, Tab works as usual. */
function nextRegion(): void {
  const regions = [...document.querySelectorAll<HTMLElement>('[data-region]')].filter((r) => r.offsetParent !== null)
  const current = regions.findIndex((r) => r.contains(document.activeElement))
  const next = regions[(current + 1) % regions.length]
  next?.querySelector<HTMLElement>('button:not(:disabled), select, textarea, input, a[href]')?.focus({ preventScroll: false })
}
