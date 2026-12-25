import { useMemo, useState } from 'react'
import { closePanel, dispatch, selectUnit, toast, useRealm } from '../../store'
import { age, COST_NOTE, LOOP_LABEL, money, plural, STATUS_SHORT, statusOf } from '../lib/format'
import { arrange, unitRows, type SortKey, type StatusFilter } from '../lib/overview'
import { LoopBadge } from '../LoopStack'
import { EngineMark } from '../ui/Crest'
import { useNow } from '../ui/hooks'
import { Screen } from '../ui/Screen'
import { askDisband } from '../unitActions'

const COLUMNS: { key: SortKey; label: string; className?: string; note?: string }[] = [
  { key: 'needs', label: 'Needs you' },
  { key: 'name', label: 'Unit' },
  { key: 'city', label: 'City' },
  { key: 'status', label: 'Doing' },
  { key: 'context', label: 'Context', className: 'right' },
  { key: 'cost', label: 'Cost est.', className: 'right', note: COST_NOTE },
  { key: 'activity', label: 'Active', className: 'right' },
]

const FILTERS: { id: StatusFilter; label: string }[] = [
  { id: 'all', label: 'All' }, { id: 'needs', label: 'Need you' }, { id: 'working', label: 'Working' }, { id: 'idle', label: 'Free' },
]

export function Overview() {
  const snapshot = useRealm((s) => s.snapshot)!
  const now = useNow()
  const [sort, setSort] = useState<{ key: SortKey; reverse: boolean }>({ key: 'needs', reverse: false })
  const [text, setText] = useState('')
  const [status, setStatus] = useState<StatusFilter>('all')
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set())
  const [order, setOrder] = useState('')

  const all = useMemo(() => unitRows(snapshot), [snapshot])
  const rows = useMemo(() => arrange(all, { sort: sort.key, reverse: sort.reverse, text, status }), [all, sort, text, status])
  // Only what is on screen counts as chosen, so a filter never hides who gets the order.
  const chosen = rows.filter((r) => picked.has(r.unit.id)).map((r) => r.unit)
  const running = chosen.filter((u) => u.status === 'working' || u.status === 'waiting')

  const toggle = (id: string) => {
    const next = new Set(picked)
    if (!next.delete(id)) next.add(id)
    setPicked(next)
  }
  const sendAll = async () => {
    const what = order.trim()
    if (!what || chosen.length === 0) return
    setOrder('')
    const results = await Promise.all(chosen.map((u) => dispatch({ type: 'unit.order', unitId: u.id, text: what, via: 'text' })))
    const sent = results.filter((r) => r.ok).length
    if (sent) toast('done', `Sent to ${plural(sent, 'unit')}`)
    if (sent === chosen.length) setPicked(new Set())
    else setOrder(what)
  }

  return (
    <Screen
      title="Units" size="full" subtitle={`${rows.length} of ${all.length}`}
      tools={
        <>
          <div className="segments" role="group" aria-label="Show">
            {FILTERS.map((f) => <button key={f.id} type="button" aria-pressed={status === f.id} onClick={() => setStatus(f.id)}>{f.label}</button>)}
          </div>
          <input className="input overview-filter" type="search" value={text} placeholder="Filter" aria-label="Filter units" onChange={(e) => setText(e.target.value)} />
        </>
      }
      footer={
        <form className="row grow" onSubmit={(e) => { e.preventDefault(); void sendAll() }}>
          <span className="nowrap num">{chosen.length} selected</span>
          <input className="input" value={order} disabled={chosen.length === 0} placeholder={chosen.length ? `One order for ${chosen.length === 1 ? chosen[0]!.name : `all ${chosen.length}`}` : 'Select units to give them one order'} aria-label="Order for the selected units" onChange={(e) => setOrder(e.target.value)} />
          <button type="submit" className="btn btn-primary" disabled={!order.trim() || chosen.length === 0}>Send order</button>
          <button type="button" className="btn" disabled={running.length === 0} onClick={() => running.forEach((u) => void dispatch({ type: 'unit.interrupt', unitId: u.id }))}>Interrupt</button>
          <button type="button" className="btn btn-danger" disabled={chosen.length === 0} onClick={() => askDisband(chosen)}>Disband</button>
        </form>
      }
    >
      <table className="table">
        <thead>
          <tr>
            <th className="check-cell">
              <label className="check"><input type="checkbox" aria-label="Select all shown" checked={rows.length > 0 && chosen.length === rows.length} onChange={() => setPicked(chosen.length === rows.length ? new Set() : new Set(rows.map((r) => r.unit.id)))} /></label>
            </th>
            {COLUMNS.map((c) => (
              <th key={c.key} className={c.className} title={c.note} aria-sort={sort.key === c.key ? (sort.reverse ? 'descending' : 'ascending') : undefined}>
                <button type="button" onClick={() => setSort({ key: c.key, reverse: sort.key === c.key && !sort.reverse })}>{c.label}{sort.key === c.key && <span aria-hidden="true">{sort.reverse ? ' ↑' : ' ↓'}</span>}</button>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map(({ unit, city, loop }) => (
            <tr key={unit.id} data-picked={picked.has(unit.id) || undefined} onClick={() => toggle(unit.id)}>
              <td className="check-cell"><label className="check" onClick={(e) => e.stopPropagation()}><input type="checkbox" aria-label={`Select ${unit.name}`} checked={picked.has(unit.id)} onChange={() => toggle(unit.id)} /></label></td>
              <td className="nowrap">{loop ? <span className="row"><LoopBadge loop={loop} size={22} /> {LOOP_LABEL[loop.kind]}</span> : <span className="faint">–</span>}</td>
              <td className="nowrap"><span className="row"><EngineMark engine={unit.engine} /><button type="button" className="link unit-link" onClick={(e) => { e.stopPropagation(); closePanel(); selectUnit(unit.id, { fly: true }) }}>{unit.name}</button></span></td>
              <td className="nowrap">{city}</td>
              <td className="doing"><span className="row"><span className="dot" data-state={statusOf(unit)} /><span className="nowrap">{STATUS_SHORT[statusOf(unit)]}</span><span className="ellipsis dim">{unit.activity || unit.objective}</span></span></td>
              <td className="right num">{unit.context ? `${Math.round((unit.context.used / unit.context.window) * 100)}%` : '–'}</td>
              <td className="right num">{unit.usage.costUsd === undefined ? '–' : money(unit.usage.costUsd)}</td>
              <td className="right num dim">{age(unit.lastActivityAt, now)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {rows.length === 0 && <p className="empty-note">No unit matches.</p>}
    </Screen>
  )
}
