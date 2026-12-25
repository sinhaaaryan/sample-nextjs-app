import type { EngineFeatures, Escort, Stance, Unit } from '@shared/types'
import { memo, useEffect, useState } from 'react'
import { dispatch, ensureTranscript, focusLoop, openConversation, openDiff, openPanel, releaseQueue, selectCity, setDraft, useRealm } from '../store'
import { age, ENGINE_NAME, plural, STANCE_LABEL, STANCES, STATUS_LABEL, statusOf, tokens } from './lib/format'
import { holdOf } from './lib/queue'
import { engineProblem, engineUsable } from './TopBar'
import { TodoList } from './TodoList'
import { Crest, EngineMark } from './ui/Crest'
import { Cost } from './ui/Cost'
import { useCity, useFeatures, useNow, useUnit } from './ui/hooks'
import { Icon, type IconName } from './ui/Icon'
import { askAction, askDisband, askRename, askSwap } from './unitActions'
import './unitpanel.css'

export function UnitPanel({ unitId, compact }: { unitId: string; compact: boolean }) {
  const unit = useUnit(unitId)
  const features = useFeatures(unit)
  const [expanded, setExpanded] = useState(false)
  if (!unit) return null
  const small = compact && !expanded
  return (
    <section className="unit-panel frame" aria-label={`Selected unit: ${unit.name}`} data-region data-small={small || undefined}>
      <Header unit={unit} />
      <Pickers unit={unit} features={features.data} />
      <Gauges unit={unit} />
      {small ? <QueueHold unit={unit} count /> : <Progress unit={unit} />}
      {!small && features.error && <p className="error-note">{features.error}</p>}
      {!small && <Actions unit={unit} features={features.data} />}
      {compact && (
        <button type="button" className="expand" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          <span className={`chev${expanded ? '' : ' up'}`}><Icon name="chevron" size={13} /></span> {expanded ? 'Show less' : 'Tasks and actions'}
        </button>
      )}
    </section>
  )
}

function Header({ unit }: { unit: Unit }) {
  const city = useCity(unit.cityId)
  const status = statusOf(unit)
  return (
    <header className="unit-head">
      <Crest id={unit.id} name={unit.name} engine={unit.engine} size={58} />
      <div className="grow">
        <h2 className="caps ellipsis" title={unit.name}>{unit.name}</h2>
        <p className="unit-status row">
          <span className="dot" data-state={status} />
          <span className="ellipsis" title={unit.activity || unit.objective}>{status === 'working' && unit.activity ? unit.activity : STATUS_LABEL[status]}</span>
        </p>
        <p className="unit-place row">
          {city && <button type="button" className="link" onClick={() => selectCity(city.id, { open: true })}>{city.name}</button>}
          {unit.worktree && <span className="mono ellipsis" title={`Own worktree on ${unit.worktree.branch}, from ${unit.worktree.baseBranch}`}>{unit.worktree.branch}</span>}
        </p>
      </div>
    </header>
  )
}

function Pickers({ unit, features }: { unit: Unit; features?: EngineFeatures }) {
  const engines = useRealm((s) => s.snapshot!.engines)
  const demo = useRealm((s) => s.snapshot!.demo)
  const { config } = unit
  const model = features?.models.find((m) => (config.model ? m.id === config.model : m.isDefault))
  const efforts = model?.efforts ?? []
  const configure = (patch: { model?: string; effort?: string; stance?: Stance }) => void dispatch({ type: 'unit.configure', unitId: unit.id, patch })
  const available = features ? features.stances.filter((s) => s.available) : STANCES.map((id) => ({ id, nativeName: '', description: '' }))
  const stance = available.find((s) => s.id === config.stance)
  return (
    <div className="pickers">
      <div className="engine-switch" role="group" aria-label="Engine">
        {engines.filter((e) => e.id === unit.engine || demo || e.id !== 'sim').map((e) => {
          const current = e.id === unit.engine
          const usable = engineUsable(e) && !unit.inTerminal
          return (
            <button
              key={e.id} type="button" aria-pressed={current} disabled={!current && !usable} onClick={() => !current && askSwap(unit, e.id)}
              title={current ? `Runs on ${e.name}` : usable ? `Hand ${unit.name} over to ${e.name}` : `${e.name}: ${unit.inTerminal ? 'once its terminal is closed' : engineProblem(e)}`}
            >
              <EngineMark engine={e.id} /> {e.name}
            </button>
          )
        })}
      </div>
      <select className="select" aria-label="Model" title={model?.description ?? 'Model'} value={config.model ?? ''} disabled={!features} onChange={(e) => configure({ model: e.target.value })}>
        {!config.model && <option value="">{model ? model.name : 'Default model'}</option>}
        {config.model && !model && <option value={config.model}>{config.model}</option>}
        {features?.models.map((m) => <option key={m.id} value={m.id} title={m.description}>{m.name}</option>)}
      </select>
      <select className="select" aria-label="Effort" title="How hard it thinks" value={config.effort ?? ''} disabled={efforts.length === 0} onChange={(e) => configure({ effort: e.target.value })}>
        {!config.effort && <option value="">{efforts.length ? 'Default effort' : 'No effort setting'}</option>}
        {config.effort && !efforts.includes(config.effort) && <option value={config.effort}>{config.effort}</option>}
        {efforts.map((e) => <option key={e} value={e}>{e}</option>)}
      </select>
      <select className="select" aria-label="Stance" title={stance?.description || 'How much it may do without asking'} value={config.stance} onChange={(e) => configure({ stance: e.target.value as Stance })}>
        {!stance && <option value={config.stance}>{STANCE_LABEL[config.stance]}</option>}
        {available.map((s) => <option key={s.id} value={s.id} title={s.description}>{STANCE_LABEL[s.id]}</option>)}
      </select>
    </div>
  )
}

function Gauges({ unit }: { unit: Unit }) {
  const { context, usage } = unit
  const share = context && context.window > 0 ? Math.min(1, context.used / context.window) : undefined
  return (
    <div className="gauges num">
      {context && share !== undefined ? (
        <div className="grow" role="meter" aria-label="Context used" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(share * 100)} title={`${tokens(context.used)} of ${tokens(context.window)} tokens of context used`}>
          <div className="row"><span className="dim">Context</span><span>{Math.round(share * 100)}%</span></div>
          <div className="gauge" data-level={share > 0.85 ? 'full' : share > 0.65 ? 'high' : 'low'}><span style={{ width: `${share * 100}%` }} /></div>
        </div>
      ) : <span className="grow faint">No context used yet</span>}
      <span title="Tokens in and out">{tokens(usage.inputTokens + usage.outputTokens)} <span className="dim">tok</span></span>
      {usage.costUsd !== undefined && <Cost usd={usage.costUsd} />}
    </div>
  )
}

function Progress({ unit }: { unit: Unit }) {
  const done = unit.todos.filter((t) => t.status === 'done').length
  const empty = !unit.todos.length && !unit.escorts.length && !unit.queue.length && !unit.suggestion && !unit.error
  if (empty) return unit.objective ? <p className="unit-objective"><span className="dim">Last order:</span> {unit.objective}</p> : null
  return (
    <div className="progress">
      {unit.error && <p className="error-note selectable">{unit.error}</p>}
      {unit.suggestion && (
        <button type="button" className="suggestion" title="Put this in the command bar" onClick={() => { setDraft(unit.id, unit.suggestion!); document.querySelector<HTMLElement>('.command-bar textarea')?.focus() }}>
          <Icon name="spark" size={14} /> <span>{unit.suggestion}</span>
        </button>
      )}
      {unit.todos.length > 0 && (
        <div>
          <h3 className="section-title caps">Tasks <span className="num dim">{done}/{unit.todos.length}</span></h3>
          <TodoList todos={unit.todos} />
        </div>
      )}
      {unit.escorts.length > 0 && (
        <div>
          <h3 className="section-title caps">Subagents</h3>
          <ul className="escorts">{unit.escorts.toSorted((a, b) => Number(b.status === 'working') - Number(a.status === 'working')).map((e) => <EscortRow key={e.id} escort={e} />)}</ul>
        </div>
      )}
      {unit.queue.length > 0 && (
        <div>
          <h3 className="section-title caps">Queued orders</h3>
          <QueueHold unit={unit} />
          <ol className="queue">
            {unit.queue.map((q) => (
              <li key={q.id} className="row">
                <span className="grow ellipsis" title={q.text}>{q.text}</span>
                <button type="button" className="icon-btn" aria-label={`Remove queued order: ${q.text}`} title="Remove from the queue" onClick={() => void dispatch({ type: 'unit.unqueue', unitId: unit.id, orderId: q.id })}><Icon name="close" size={13} /></button>
              </li>
            ))}
          </ol>
        </div>
      )}
    </div>
  )
}

/** Why the queue does not move, and the way to make it. */
function QueueHold({ unit, count = false }: { unit: Unit; count?: boolean }) {
  const loops = useRealm((s) => s.snapshot!.loops)
  const items = useRealm((s) => s.transcripts[unit.id]?.items)
  const hold = holdOf(unit, loops, items)
  const held = !!hold
  useEffect(() => { if (held) ensureTranscript(unit.id) }, [held, unit.id])
  if (!hold) return null
  const loop = hold.requestId && loops.find((l) => l.requestId === hold.requestId && l.state !== 'closed')
  return (
    <div className="queue-hold">
      {count && <b>{plural(unit.queue.length, 'queued order')}. </b>}{hold.why}{' '}
      {hold.free && <button type="button" className="link" title="The first goes out now, the rest follow one by one" onClick={() => void releaseQueue(unit)}>{unit.queue.length === 1 ? 'Send it now' : 'Send them now'}</button>}
      {loop && <button type="button" className="link" onClick={() => focusLoop(loop)}>Show it</button>}
    </div>
  )
}

const ESCORT_STATE = { working: 'working', done: 'ok', failed: 'failed', stopped: 'dormant' } as const

const EscortRow = memo(function EscortRow({ escort }: { escort: Escort }) {
  const now = useNow()
  return (
    <li className="row" title={escort.task}>
      <span className="dot" data-state={ESCORT_STATE[escort.status]} />
      <span className="ellipsis"><b>{escort.name}</b> <span className="dim">{(escort.status === 'working' && escort.activity) || escort.task}</span></span>
      <span className="faint num escort-age">{escort.status === 'working' ? age(escort.startedAt, now) : escort.status}</span>
    </li>
  )
})

function Actions({ unit, features }: { unit: Unit; features?: EngineFeatures }) {
  const running = unit.status === 'working' || unit.status === 'waiting' || unit.status === 'starting'
  const blocked = (needsIdle?: boolean) => (unit.inTerminal ? 'once its terminal is closed' : needsIdle && running ? 'once it is idle' : undefined)
  return (
    <div className="actions" role="group" aria-label="Actions">
      <Tile icon="chat" label="Talk" note={`Open the conversation with ${unit.name} (C)`} onClick={() => openConversation(unit.id)} />
      <Tile icon="stop" label="Interrupt" note="Stop what it is doing now" disabled={!running} onClick={() => void dispatch({ type: 'unit.interrupt', unitId: unit.id })} />
      <Tile icon="diff" label="Changes" note="See uncommitted changes" onClick={() => openDiff(unit.id)} />
      <Tile icon="shell" label="Terminal" note={`Open ${ENGINE_NAME[unit.engine]} in its own terminal, or a shell`} onClick={() => openPanel({ kind: 'terminal', unitId: unit.id, mode: 'engine' })} />
      {features?.actions.map((a) => (
        <Tile
          key={a.id} icon={a.icon} label={a.label} short={a.short} danger={a.danger} disabled={!!blocked(a.needsIdle)}
          note={blocked(a.needsIdle) ? `${a.description} (${blocked(a.needsIdle)})` : a.description} onClick={() => askAction(unit, a)}
        />
      ))}
      <Tile icon="rename" label="Rename" note="Give it another name" onClick={() => askRename(unit)} />
      <Tile icon="disband" label="Disband" note="Take it off the map. Its conversation stays on disk." danger onClick={() => askDisband([unit])} />
      {features && features.mcpServers.length > 0 && <McpLine features={features} />}
    </div>
  )
}

function McpLine({ features }: { features: EngineFeatures }) {
  const connected = features.mcpServers.filter((m) => m.status === 'connected').length
  const broken = features.mcpServers.filter((m) => m.status === 'failed' || m.status === 'needs-auth')
  return (
    <p className="mcp-line" title={features.mcpServers.map((m) => `${m.name}: ${m.status}${m.error ? ` (${m.error})` : ''}`).join('\n')}>
      <Icon name="plug" size={13} /> <span>{plural(connected, 'MCP server')} connected{broken.length > 0 && <span className="stats-del">, {broken.map((m) => m.name).join(', ')} {broken.some((m) => m.status === 'needs-auth') ? 'needs sign-in' : 'failed'}</span>}</span>
    </p>
  )
}

function Tile({ icon, label, short = label, note, danger, disabled, onClick }: { icon: IconName; label: string; short?: string; note: string; danger?: boolean; disabled?: boolean; onClick(): void }) {
  return (
    <button type="button" className="tile" data-danger={danger || undefined} disabled={disabled} title={short === label ? note : `${label}: ${note}`} aria-label={`${label}. ${note}`} onClick={onClick}>
      <Icon name={icon} size={18} />
      <span>{short}</span>
    </button>
  )
}
