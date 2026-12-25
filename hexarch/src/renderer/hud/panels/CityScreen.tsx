import type { City, PastSession, Unit } from '@shared/types'
import { useState } from 'react'
import { closePanel, dispatch, openDiff, openPanel, selectUnit, useRealm } from '../../store'
import { bannerColor } from '../../world/palette'
import { CommitForm } from '../card/bodies'
import { age, ENGINE_NAME, plural, shortPath, STATUS_SHORT, statusOf } from '../lib/format'
import { askRemoveCity, askRenameCity } from '../palette'
import { Crest, EngineMark } from '../ui/Crest'
import { DiffStat } from '../ui/DiffView'
import { useCity, useNow, useQuery } from '../ui/hooks'
import { Icon } from '../ui/Icon'
import { Screen } from '../ui/Screen'

export function CityScreen({ cityId }: { cityId: string }) {
  const city = useCity(cityId)
  const units = useRealm((s) => s.snapshot!.units)
  if (!city) return null
  const garrison = units.filter((u) => u.cityId === cityId)
  return (
    <Screen
      title={city.name} size="large"
      subtitle={<button type="button" className="link mono" title={`${city.path} (show in Finder)`} onClick={() => void window.hexarch.revealPath(city.path)}>{shortPath(city.path)}</button>}
      tools={
        <>
          <button type="button" className="btn" onClick={() => openPanel({ kind: 'new-unit', cityId })}><Icon name="plus" size={15} /> New unit</button>
          <button type="button" className="icon-btn" aria-label="Rename city" title="Rename" onClick={() => askRenameCity(cityId, city.name)}><Icon name="rename" size={16} /></button>
          <button type="button" className="icon-btn" aria-label="Remove city from the map" title="Remove from the map" onClick={() => askRemoveCity(cityId, city.name, garrison.length)}><Icon name="disband" size={16} /></button>
        </>
      }
    >
      <div className="city-banner" style={{ background: bannerColor(city.color) }} />
      {city.missing && <p className="error-note">This folder is gone or not reachable. Its units cannot work until it is back.</p>}
      <div className="city-grid">
        <div className="city-col">
          <Garrison units={garrison} cityId={cityId} />
          <Backlog city={city} units={garrison} />
        </div>
        <div className="city-col">
          <Git city={city} />
          <PastSessions city={city} units={garrison} />
        </div>
      </div>
    </Screen>
  )
}

function Garrison({ units, cityId }: { units: Unit[]; cityId: string }) {
  const go = (id: string) => { closePanel(); selectUnit(id, { fly: true }) }
  return (
    <section>
      <h3 className="section-title caps">Units <span className="dim num">{units.length}</span></h3>
      {units.length === 0 && <p className="dim">No units here. <button type="button" className="link" onClick={() => openPanel({ kind: 'new-unit', cityId })}>Send the first one</button></p>}
      <ul className="list">
        {units.map((u) => (
          <li key={u.id}>
            <button type="button" className="list-row" onClick={() => go(u.id)}>
              <Crest id={u.id} name={u.name} engine={u.engine} size={30} />
              <span className="grow"><b>{u.name}</b><span className="ellipsis block dim">{u.activity || u.objective || 'No orders yet'}</span></span>
              <span className="row nowrap"><span className="dot" data-state={statusOf(u)} /> {STATUS_SHORT[statusOf(u)]}</span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  )
}

function Backlog({ city, units }: { city: City; units: Unit[] }) {
  const [text, setText] = useState('')
  const add = () => {
    const order = text.trim()
    if (!order) return
    setText('')
    void dispatch({ type: 'backlog.add', cityId: city.id, text: order }).then((r) => { if (!r.ok) setText(order) })
  }
  return (
    <section>
      <h3 className="section-title caps">Backlog <span className="dim num">{city.backlog.length}</span></h3>
      <p className="help">Free units take these when the turn ends.</p>
      <ol className="list">
        {city.backlog.map((o) => (
          <li key={o.id} className="list-row static">
            <span className="grow backlog-text" title={o.text}>{o.text}</span>
            <select className="select give" aria-label={`Give to a unit: ${o.text}`} value="" disabled={units.length === 0} onChange={(e) => void dispatch({ type: 'backlog.assign', cityId: city.id, orderId: o.id, unitId: e.target.value })}>
              <option value="" disabled>Give to</option>
              {units.map((u) => <option key={u.id} value={u.id}>{u.name}{u.status === 'working' ? ' (working)' : ''}</option>)}
            </select>
            <button type="button" className="icon-btn" aria-label={`Remove from backlog: ${o.text}`} title="Remove" onClick={() => void dispatch({ type: 'backlog.remove', cityId: city.id, orderId: o.id })}><Icon name="close" size={14} /></button>
          </li>
        ))}
      </ol>
      <form className="row" onSubmit={(e) => { e.preventDefault(); add() }}>
        <input className="input" value={text} placeholder="Add something to do later" aria-label="New backlog order" onChange={(e) => setText(e.target.value)} />
        <button type="submit" className="btn" disabled={!text.trim()}>Add</button>
      </form>
    </section>
  )
}

function Git({ city }: { city: City }) {
  const [committing, setCommitting] = useState(false)
  const { git } = city
  const refresh = <button type="button" className="icon-btn" aria-label="Refresh git state" title="Refresh" onClick={() => void dispatch({ type: 'city.refresh', cityId: city.id })}><Icon name="refresh" size={15} /></button>
  if (!git) return <section><h3 className="section-title caps row">Git {refresh}</h3><p className="dim">This folder is not a git repository, so there are no diffs, commits or worktrees.</p></section>
  return (
    <section>
      <h3 className="section-title caps row">Git {refresh}</h3>
      <p className="row wrap"><Icon name="fork" size={15} /> <span className="mono">{git.branch}</span>{git.ahead > 0 && <span className="dim">{git.ahead} ahead</span>}{git.behind > 0 && <span className="dim">{git.behind} behind</span>}</p>
      {git.changedFiles === 0 ? <p className="dim">Nothing to commit.</p> : (
        <>
          <p className="row">{plural(git.changedFiles, 'file')} changed <DiffStat insertions={git.insertions} deletions={git.deletions} /></p>
          {committing ? (
            <CommitForm onCommit={(message) => { setCommitting(false); void dispatch({ type: 'city.commit', cityId: city.id, message }) }} />
          ) : (
            <div className="row"><button type="button" className="btn btn-primary" onClick={() => setCommitting(true)}>Commit</button><button type="button" className="btn" onClick={() => openDiff(undefined, city.id)}>See the diff</button></div>
          )}
        </>
      )}
    </section>
  )
}

function PastSessions({ city, units }: { city: City; units: Unit[] }) {
  const { data, error, loading, reload } = useQuery('pastSessions', { cityId: city.id }, units.length)
  const now = useNow()
  const [filter, setFilter] = useState('')
  const [adopting, setAdopting] = useState<string>()
  const shown = data?.filter((s) => `${s.title} ${s.branch ?? ''} ${ENGINE_NAME[s.engine]}`.toLowerCase().includes(filter.toLowerCase()))
  const adopt = async (s: PastSession) => {
    setAdopting(s.sessionId)
    const result = await dispatch({ type: 'unit.spawn', cityId: city.id, engine: s.engine, resumeSessionId: s.sessionId })
    setAdopting(undefined)
    if (result.ok && result.data.unitId) { closePanel(); selectUnit(result.data.unitId, { fly: true }) }
  }
  return (
    <section>
      <h3 className="section-title caps">Past sessions</h3>
      <p className="help">Claude Code and Codex sessions found on disk for this folder. Adopting one makes it a unit with its whole conversation.</p>
      {error && <p className="error-note">{error} <button type="button" className="link" onClick={reload}>Try again</button></p>}
      {loading && !data && <p className="dim">Looking</p>}
      {data?.length === 0 && <p className="dim">None found.</p>}
      {data && data.length > 6 && <input className="input" type="search" placeholder="Filter sessions" aria-label="Filter sessions" value={filter} onChange={(e) => setFilter(e.target.value)} />}
      <ul className="list list-scroll">
        {shown?.map((s) => (
          <li key={s.engine + s.sessionId} className="list-row static">
            <EngineMark engine={s.engine} />
            <span className="grow"><span className="ellipsis block" title={s.title}>{s.title || 'Untitled'}</span><span className="faint">{ENGINE_NAME[s.engine]}, {age(s.updatedAt, now)}{s.branch && `, ${s.branch}`}</span></span>
            {s.unitId ? (
              <button type="button" className="link" onClick={() => { closePanel(); selectUnit(s.unitId!, { fly: true }) }}>{units.find((u) => u.id === s.unitId)?.name ?? 'On the map'}</button>
            ) : (
              <button type="button" className="btn" disabled={adopting !== undefined} onClick={() => void adopt(s)}>{adopting === s.sessionId ? 'Adopting' : 'Adopt'}</button>
            )}
          </li>
        ))}
      </ul>
    </section>
  )
}
