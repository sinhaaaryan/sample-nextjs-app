import type { RealmQueries, RealmQuery } from '@shared/commands'
import type { City, Unit } from '@shared/types'
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent, type MouseEvent } from 'react'
import { message, services, useRealm } from '../../store'
import type { VoiceState } from '../../voice/types'
import { seenLongEnough } from '../lib/loops'
import { confirms } from '../lib/shortcuts'

/** Re-renders as time passes, for ages and durations. */
export function useNow(everyMs = 20_000): number {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), everyMs)
    return () => clearInterval(timer)
  }, [everyMs])
  return now
}

/**
 * For what comes up right under a press: a second click, or a key still held down, was meant for what was there
 * before. `armed` tells whether the press being handled came after `step` had been on screen for a moment; `guard`
 * goes on the element around the buttons and fields, and keeps early and repeated presses from them.
 */
export function usePressGuard(step: unknown = 0) {
  const shownAt = useRef<number>(undefined)
  useLayoutEffect(() => {
    shownAt.current = undefined
    // The first callback runs before it is painted, the second one after.
    let frame = requestAnimationFrame(() => { frame = requestAnimationFrame(() => { shownAt.current = performance.now() }) })
    return () => cancelAnimationFrame(frame)
  }, [step])
  const armed = () => seenLongEnough(shownAt.current, window.event?.timeStamp ?? performance.now())
  const swallow = (e: KeyboardEvent | MouseEvent) => { e.preventDefault(); e.stopPropagation() }
  const guard = {
    onKeyDownCapture: (e: KeyboardEvent) => { if (confirms(e.nativeEvent, e.target as HTMLElement) && (e.repeat || !armed())) swallow(e) },
    onClickCapture: (e: MouseEvent) => { if ((e.target as HTMLElement).closest('[type=submit]') && !armed()) swallow(e) },
  }
  return { armed, guard }
}

export const useUnit = (id: string | undefined): Unit | undefined => useRealm((s) => s.snapshot?.units.find((u) => u.id === id))
export const useCity = (id: string | undefined): City | undefined => useRealm((s) => s.snapshot?.cities.find((c) => c.id === id))

export interface QueryState<T> {
  data?: T
  error?: string
  loading: boolean
  reload(): void
}

/**
 * Runs a query, again whenever `args` or `version` change. Keeps the last answer meanwhile if the
 * args are the same; an answer that arrives after the args have changed is dropped. Nothing is
 * cached beyond what is on screen.
 */
export function useQuery<Q extends RealmQuery>(name: Q, args: RealmQueries[Q]['args'] | null, version: unknown = 0): QueryState<RealmQueries[Q]['result']> {
  const key = args && JSON.stringify(args)
  const [state, setState] = useState<{ key: string | null; data?: RealmQueries[Q]['result']; error?: string; loading: boolean }>({ key: null, loading: true })
  const [round, setRound] = useState(0)
  useEffect(() => {
    if (key === null) return
    let current = true
    setState((s) => (s.key === key ? { ...s, loading: true } : { key, loading: true }))
    window.hexarch.query(name, JSON.parse(key) as RealmQueries[Q]['args']).then(
      (data) => current && setState({ key, data, loading: false }),
      (e: unknown) => current && setState({ key, error: message(e), loading: false }),
    )
    return () => { current = false }
  }, [name, key, version, round])
  const reload = useCallback(() => setRound((r) => r + 1), [])
  return state.key === key ? { ...state, reload } : { loading: key !== null, reload }
}

/** What the unit's engine offers. Asked again when main says it changed or the engine is swapped. */
export function useFeatures(unit: Unit | undefined) {
  const version = useRealm((s) => (unit ? s.featuresVersion[unit.id] : 0))
  return useQuery('features', unit ? { unitId: unit.id } : null, `${unit?.engine}:${version ?? 0}`)
}

const SILENT: VoiceState = { phase: 'unavailable', level: 0, speaking: false }
const subscribeVoice = (listener: () => void) => services.voice?.subscribe(listener) ?? (() => {})
const voiceState = () => services.voice?.getState() ?? SILENT

export const useVoice = (): VoiceState => useSyncExternalStore(subscribeVoice, voiceState)

export function useWindowSize(): { width: number; height: number } {
  const [size, setSize] = useState({ width: innerWidth, height: innerHeight })
  useEffect(() => {
    const update = () => setSize({ width: innerWidth, height: innerHeight })
    addEventListener('resize', update)
    return () => removeEventListener('resize', update)
  }, [])
  return size
}
