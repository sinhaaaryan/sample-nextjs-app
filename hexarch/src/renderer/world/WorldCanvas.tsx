import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react'
import { WorldScene } from './scene'
import type { WorldCanvasProps } from './types'
import './world.css'

type Health = 'ok' | 'lost' | 'unsupported'

/** How long a lost WebGL context gets to come back by itself before a way out is offered. */
const PATIENCE = 4000

export function WorldCanvas(props: WorldCanvasProps) {
  const { model, insets, ref } = props
  const container = useRef<HTMLDivElement>(null)
  const scene = useRef<WorldScene | null>(null)
  const latest = useRef(props)
  const [health, setHealth] = useState<Health>('ok')
  const [attempt, setAttempt] = useState(0)

  useLayoutEffect(() => {
    latest.current = props
  })

  useLayoutEffect(() => {
    let world: WorldScene
    try {
      world = new WorldScene(container.current!, () => latest.current)
    } catch (error) {
      console.error('The map could not start', error)
      setHealth('unsupported')
      return
    }
    setHealth('ok')
    world.onHealth = setHealth
    world.setInsets(latest.current.insets)
    world.setModel(latest.current.model)
    scene.current = world
    return () => {
      scene.current = null
      world.dispose()
    }
  }, [attempt])

  useLayoutEffect(() => scene.current?.setModel(model), [model])
  const { top, right, bottom, left } = insets
  useLayoutEffect(() => scene.current?.setInsets({ top, right, bottom, left }), [top, right, bottom, left])

  useImperativeHandle(ref, () => ({
    flyTo: (hex, options) => scene.current?.flyTo(hex, options),
    frameAll: () => scene.current?.frameAll(),
    zoomBy: (factor) => scene.current?.zoomBy(factor),
  }), [])

  return (
    <div ref={container} className="hx-world" role="region" aria-label="World map">
      {health === 'unsupported' && (
        <div className="hx-notice" role="alert">
          <strong>The map needs WebGL</strong>
          <p>This Mac did not provide a graphics context. Your agents keep running; quit and reopen Hexarch, or check that hardware acceleration is available.</p>
          <button type="button" onClick={() => setAttempt((n) => n + 1)}>Try again</button>
        </div>
      )}
      {health === 'lost' && <LostNotice onRetry={() => setAttempt((n) => n + 1)} />}
    </div>
  )
}

function LostNotice({ onRetry }: { onRetry(): void }) {
  const [waited, setWaited] = useState(false)
  useEffect(() => {
    const timer = setTimeout(() => setWaited(true), PATIENCE)
    return () => clearTimeout(timer)
  }, [])
  return (
    <div className="hx-notice" role="status">
      <strong>Redrawing the map</strong>
      <p>The graphics system was reset. Your agents are not affected.</p>
      {waited && <button type="button" onClick={onRetry}>Redraw now</button>}
    </div>
  )
}
