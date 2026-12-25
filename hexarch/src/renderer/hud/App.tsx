import type { Hex } from '@shared/types'
import { useCallback, useEffect, useLayoutEffect, useMemo, useState, type CSSProperties, type MouseEvent } from 'react'
import { deselect, dispatch, selectCity, selectUnit, services, useRealm } from '../store'
import { Minimap, toWorldModel, WorldCanvas } from '../world'
import type { WorldHandle } from '../world/types'
import './app.css'
import { AllClear } from './card/AllClear'
import { LoopCard } from './card/LoopCard'
import { CommandBar } from './CommandBar'
import { DialogHost } from './DialogHost'
import { Dock } from './Dock'
import { FirstRun } from './FirstRun'
import { GroundMenu } from './GroundMenu'
import { LoopStack } from './LoopStack'
import { PanelHost } from './panels/PanelHost'
import { Toasts } from './Toasts'
import { TopBar } from './TopBar'
import { TurnButton } from './TurnButton'
import { useWindowSize } from './ui/hooks'
import { Icon } from './ui/Icon'
import { UnitPanel } from './UnitPanel'
import { useShortcuts } from './useShortcuts'
import { VoiceStrip } from './VoiceStrip'

const setWorld = (handle: WorldHandle | null) => { services.world = handle }
const moveUnit = (unitId: string, hex: Hex) => void dispatch({ type: 'unit.move', unitId, hex })
const openGroundMenu = (hex: Hex, at: { x: number; y: number }) => useRealm.setState({ groundMenu: { hex, ...at } })
const jump = (hex: Hex) => services.world?.flyTo(hex)

/** A click should not park the focus on a button, or Space and Enter would press it again. */
function keepFocus(e: MouseEvent) {
  if ((e.target as Element).closest('button') && !(e.target as Element).closest('.xterm')) e.preventDefault()
}

export function App() {
  useShortcuts()
  const snapshot = useRealm((s) => s.snapshot)
  const loadError = useRealm((s) => s.loadError)

  if (!snapshot) {
    return (
      <div className="splash">
        <h1 className="caps">Hexarch</h1>
        {loadError ? <p className="error-note" role="alert">{loadError}</p> : <p className="dim">Loading your map</p>}
      </div>
    )
  }
  return <Realm />
}

function Realm() {
  const snapshot = useRealm((s) => s.snapshot)!
  const unitId = useRealm((s) => s.selectedUnitId)
  const cityId = useRealm((s) => s.selectedCityId)
  const focused = useRealm((s) => s.focused)
  const allClear = useRealm((s) => s.allClear)
  const panel = useRealm((s) => s.panel)
  const dialog = useRealm((s) => s.dialog)
  const dock = useRealm((s) => s.dock) && !!unitId
  const dockWide = useRealm((s) => s.dockWide)
  const window = useWindowSize()

  const model = useMemo(() => toWorldModel(snapshot, { unitId, cityId }), [snapshot, unitId, cityId])
  const loopId = focused?.loop.id
  const insets = useInsets([loopId, unitId, dock, dockWide, window.width, window.height])

  const target = focused && (snapshot.units.find((u) => u.id === focused.loop.unitId) ?? snapshot.cities.find((c) => c.id === focused.loop.cityId))
  useEffect(() => {
    if (!target) return
    // One frame later, so the map already knows how much of it the card covers.
    const frame = requestAnimationFrame(() => services.world?.flyTo(target.hex, { close: true }))
    return () => cancelAnimationFrame(frame)
    // Only when the walk moves on, not when the unit does.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loopId])

  const openCity = useCallback((id: string) => selectCity(id, { open: true }), [])
  const pickUnit = useCallback((id: string) => selectUnit(id), [])
  const empty = snapshot.cities.length === 0
  const column = { '--dock': dock && dockWide ? `min(820px, calc(100vw - var(--right) - 4 * var(--gap) - ${focused ? 440 : 40}px))` : 'var(--left)' } as CSSProperties

  return (
    <div className="app" onMouseDown={keepFocus} style={column}>
      <WorldCanvas model={model} onSelectUnit={pickUnit} onSelectCity={openCity} onDeselect={deselect} onMoveUnit={moveUnit} onGroundMenu={openGroundMenu} insets={insets} ref={setWorld} />
      <TopBar />
      {empty ? (
        <main className="hud" inert={!!panel || !!dialog}><FirstRun /></main>
      ) : (
        <main className="hud" inert={!!panel || !!dialog}>
          <div className="col-left">
            {dock && unitId && <Dock unitId={unitId} key={unitId} />}
            {unitId && <UnitPanel unitId={unitId} compact={dock && window.height < 940} />}
          </div>
          <div className="col-center">
            {focused ? <LoopCard key={focused.loop.id} focused={focused} /> : allClear && <AllClear />}
          </div>
          <CommandBar />
          <div className="col-right">
            <LoopStack />
            <TurnButton />
            <MapCorner model={model} />
          </div>
          <GroundMenu />
        </main>
      )}
      {panel && <PanelHost panel={panel} />}
      {dialog && <DialogHost dialog={dialog} />}
      <VoiceStrip />
      <Toasts />
      <TurnBanner />
    </div>
  )
}

function MapCorner({ model }: { model: ReturnType<typeof toWorldModel> }) {
  const { width } = useWindowSize()
  const side = width >= 1800 ? 296 : width >= 1280 ? 252 : 236
  return (
    <section className="map-corner frame" aria-label="Minimap" data-region tabIndex={-1}>
      <Minimap model={model} width={side - 16} height={Math.round((side - 16) * 0.56)} onJump={jump} />
      <div className="map-tools">
        <button type="button" className="icon-btn" onClick={() => services.world?.zoomBy(1.3)} aria-label="Zoom in" title="Zoom in"><Icon name="plus" size={15} /></button>
        <button type="button" className="icon-btn" onClick={() => services.world?.zoomBy(1 / 1.3)} aria-label="Zoom out" title="Zoom out"><span className="minus" /></button>
        <button type="button" className="icon-btn" onClick={() => services.world?.frameAll()} aria-label="Show the whole map" title="Show the whole map (0)"><Icon name="wide" size={15} /></button>
      </div>
    </section>
  )
}

function TurnBanner() {
  const turn = useRealm((s) => s.banner)
  return turn === null ? null : <div className="turn-banner caps" role="status" key={turn}><span>Turn {turn}</span></div>
}

const NO_INSETS = { top: 42, right: 0, bottom: 0, left: 0 }

/** How much of the map the panels cover right now, read back from the layout CSS produced. */
function useInsets(deps: readonly unknown[]) {
  const [insets, setInsets] = useState(NO_INSETS)
  useLayoutEffect(() => {
    const box = (selector: string) => document.querySelector(selector)?.getBoundingClientRect()
    const dock = box('.dock')
    const card = box('.loop-card')
    const unit = box('.unit-panel')
    const next = {
      top: box('.top-bar')?.bottom ?? 42,
      left: dock?.right ?? 0,
      right: innerWidth - ((card ?? box('.col-right'))?.left ?? innerWidth),
      bottom: innerHeight - ((card && !dock ? unit : undefined) ?? box('.command-bar') ?? { top: innerHeight }).top,
    }
    // Too narrow to show anything: centre behind the panels rather than nowhere.
    if (innerWidth - next.left - next.right < 140) next.left = 0
    setInsets((old) => (JSON.stringify(old) === JSON.stringify(next) ? old : next))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps)
  return insets
}
