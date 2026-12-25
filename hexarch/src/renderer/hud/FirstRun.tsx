import { askTrust, dispatch, useRealm } from '../store'
import './firstrun.css'
import { pickFolder } from './panels/FoundCity'
import { EngineCard } from './panels/SettingsPanel'
import { engineUsable } from './TopBar'
import { Icon } from './ui/Icon'

/** Before there is anything on the map: can the agents run, and where should the first ones work. */
export function FirstRun() {
  const { engines, demo } = useRealm((s) => s.snapshot)!
  const shown = engines.filter((e) => demo || e.id !== 'sim')
  const ready = shown.filter(engineUsable)

  const found = async () => {
    const path = await pickFolder()
    if (path) askTrust({ type: 'city.found', path })
  }

  return (
    <section className="first-run frame" aria-label="Get started">
      <h1 className="caps">Hexarch</h1>
      <p className="first-lead">Every project is a city. Every coding agent is a unit. Whatever needs you comes to you, one thing at a time.</p>
      <hr className="rule" />
      <div className="stack-tight first-engines">
        {shown.map((e) => <EngineCard key={e.id} engine={e} />)}
        {shown.length === 0 && <p className="dim">Looking for Claude Code and Codex</p>}
        {ready.length < shown.length && <button type="button" className="link" onClick={() => void dispatch({ type: 'engines.probe' })}>Check again</button>}
      </div>
      <button type="button" className="btn btn-primary first-go" onClick={() => void found()}><Icon name="folder" size={18} /> Choose a project folder</button>
      <p className="faint">{ready.length === 0 ? 'You can found a city now, but units need at least one of these.' : 'Nothing in the folder is changed until you give an order.'}</p>
    </section>
  )
}
