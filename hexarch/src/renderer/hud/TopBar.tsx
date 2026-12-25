import type { EngineStatus } from '@shared/types'
import { openPalette, togglePanel, useRealm, type Panel } from '../store'
import { COST_NOTE, money, plural, tokens } from './lib/format'
import './topbar.css'
import { EngineMark } from './ui/Crest'
import { Icon, type IconName } from './ui/Icon'

export function TopBar() {
  const snapshot = useRealm((s) => s.snapshot)!
  const panel = useRealm((s) => s.panel?.kind)
  const dialog = useRealm((s) => s.dialog)
  const { turn, totals, engines, demo } = snapshot
  return (
    <header className="top-bar" data-mac={window.hexarch.platform === 'darwin' || undefined} data-region inert={!!dialog}>
      <div className="turn-number caps" title={`${plural(turn.loopsClosed, 'loop')} closed and ${plural(turn.ordersGiven, 'order')} given this turn`}>
        Turn <span className="num">{turn.number}</span>
      </div>
      <dl className="totals">
        <Total label="Tokens" short="tok" value={tokens(totals.tokens)} note={`${tokens(turn.tokens)} this turn`} />
        <Total label="Cost" short="est." value={money(totals.costUsd)} note={`${money(turn.costUsd)} this turn. ${COST_NOTE}`} />
        <Total label="Loops closed" short="closed" value={String(totals.loopsClosed)} note={`${turn.loopsClosed} this turn`} />
      </dl>
      {demo && <span className="demo-tag" title="These agents are simulated. Nothing is sent anywhere.">Demo with simulated agents</span>}
      <div className="grow" />
      <ul className="engines" aria-label="Engines">
        {engines.filter((e) => e.id !== 'sim' || demo).map((e) => <EngineHealth key={e.id} engine={e} />)}
      </ul>
      <nav className="menus" aria-label="Panels">
        <Menu icon="list" label="Units" keys="F" panel={{ kind: 'overview' }} current={panel === 'overview'} />
        <Menu icon="book" label="Ledger" keys="L" panel={{ kind: 'ledger' }} current={panel === 'ledger'} />
        <button type="button" className="menu-btn" onClick={openPalette} title="Every command (⌘K)"><Icon name="search" size={16} /><span>Commands</span></button>
        <Menu icon="settings" label="Settings" keys="," panel={{ kind: 'settings' }} current={panel === 'settings'} iconOnly />
        <Menu icon="question" label="Keyboard shortcuts" keys="?" panel={{ kind: 'shortcuts' }} current={panel === 'shortcuts'} iconOnly />
      </nav>
    </header>
  )
}

function Total({ label, short, value, note }: { label: string; short?: string; value: string; note: string }) {
  return (
    <div className="total" title={`${label}: ${value}, ${note}`}>
      <dt className="sr-only">{label}</dt>
      <dd className="num">{value}{short && <small aria-hidden="true"> {short}</small>}</dd>
    </div>
  )
}

export const engineUsable = (e: EngineStatus): boolean => e.installed && e.signedIn !== false && !e.problem

export const engineProblem = (e: EngineStatus): string =>
  !e.installed ? 'Not installed' : e.signedIn === false ? 'Not signed in' : (e.problem ?? 'Ready')

function EngineHealth({ engine }: { engine: EngineStatus }) {
  const ok = engineUsable(engine)
  const text = ok ? `${engine.name} ${engine.version ?? ''}`.trim() : `${engine.name}: ${engineProblem(engine)}`
  return (
    <li>
      <button type="button" className="engine-health" data-ok={ok} onClick={() => togglePanel({ kind: 'settings' })} title={text} aria-label={text}>
        <EngineMark engine={engine.id} />
        <span className="engine-name">{engine.name}</span>
        {!ok && <span className="engine-problem">{engineProblem(engine)}</span>}
        {ok && <span className="dot" data-state="ok" />}
      </button>
    </li>
  )
}

function Menu({ icon, label, keys, panel, current, iconOnly }: { icon: IconName; label: string; keys: string; panel: Panel; current: boolean; iconOnly?: boolean }) {
  return (
    <button type="button" className="menu-btn" aria-pressed={current} aria-label={label} title={`${label} (${keys})`} onClick={() => togglePanel(panel)}>
      <Icon name={icon} size={16} />
      {!iconOnly && <span>{label}</span>}
    </button>
  )
}
