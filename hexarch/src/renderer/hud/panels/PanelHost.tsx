import { lazy, Suspense } from 'react'
import type { Panel } from '../../store'
import { Markdown } from '../ui/Markdown'
import { Screen } from '../ui/Screen'
import { CityScreen } from './CityScreen'
import { DiffPanel } from './DiffPanel'
import { FoundCity } from './FoundCity'
import { Ledger } from './Ledger'
import { NewUnit } from './NewUnit'
import { Overview } from './Overview'
import './panels.css'
import { SettingsPanel } from './SettingsPanel'
import { Shortcuts } from './Shortcuts'

// xterm is only needed once a terminal is opened.
const TerminalPanel = lazy(() => import('./TerminalPanel'))

export function PanelHost({ panel }: { panel: Panel }) {
  switch (panel.kind) {
    case 'city': return <CityScreen key={panel.cityId} cityId={panel.cityId} />
    case 'overview': return <Overview />
    case 'ledger': return <Ledger />
    case 'settings': return <SettingsPanel />
    case 'shortcuts': return <Shortcuts />
    case 'new-unit': return <NewUnit cityId={panel.cityId} hex={panel.hex} />
    case 'found-city': return <FoundCity hex={panel.hex} />
    case 'diff': return <DiffPanel key={panel.cityId + panel.unitId} cityId={panel.cityId} unitId={panel.unitId} commit={panel.commit} />
    case 'terminal': return <Suspense fallback={null}><TerminalPanel key={panel.unitId + panel.mode} unitId={panel.unitId} mode={panel.mode} /></Suspense>
    case 'output': return <Screen title={panel.title}><Markdown text={panel.markdown} /></Screen>
  }
}
