import type { Loop } from '@shared/types'
import { useMemo, useState } from 'react'
import { closePanel, selectUnit, useRealm } from '../../store'
import { age, COST_NOTE, duration, LOOP_LABEL, money, tokens } from '../lib/format'
import { loopOwner } from '../lib/loops'
import { LoopBadge } from '../LoopStack'
import { useNow, useQuery } from '../ui/hooks'
import { Screen } from '../ui/Screen'

const HOW: Record<NonNullable<Loop['resolution']>['how'], string> = {
  answered: 'Answered', ordered: 'Given an order', acknowledged: 'Read', committed: 'Committed', resolved: 'Settled', dismissed: 'Closed',
}

export function Ledger() {
  const snapshot = useRealm((s) => s.snapshot)!
  const { data, error, loading } = useQuery('ledger', {}, `${snapshot.turn.number}:${snapshot.totals.loopsClosed}`)
  const [text, setText] = useState('')
  const now = useNow()
  const turns = useMemo(() => {
    const past = data?.turns.filter((t) => t.number !== snapshot.turn.number) ?? []
    return [...past, snapshot.turn].sort((a, b) => b.number - a.number)
  }, [data, snapshot.turn])
  const loops = useMemo(() => {
    const words = text.toLowerCase()
    return (data?.loops ?? [])
      .filter((l) => l.state === 'closed' && `${loopOwner(l, snapshot)} ${l.title} ${LOOP_LABEL[l.kind]}`.toLowerCase().includes(words))
      .sort((a, b) => (b.closedAt ?? 0) - (a.closedAt ?? 0))
      .slice(0, 300)
  }, [data, text, snapshot])

  return (
    <Screen title="Ledger" size="full">
      {error && <p className="error-note">{error}</p>}
      <div className="ledger">
        <section>
          <h3 className="section-title caps">Turns</h3>
          <table className="table">
            <thead><tr><th>Turn</th><th className="right">Orders</th><th className="right">Closed</th><th className="right">Left open</th><th className="right">Tokens</th><th className="right" title={COST_NOTE}>Cost est.</th><th className="right">Length</th></tr></thead>
            <tbody>
              {turns.map((t) => (
                <tr key={t.number}>
                  <td className="num"><b>{t.number}</b>{!t.endedAt && <span className="dim"> now</span>}</td>
                  <td className="right num">{t.ordersGiven}</td>
                  <td className="right num">{t.loopsClosed}</td>
                  <td className="right num">{t.endedAt ? t.carriedOver : '–'}</td>
                  <td className="right num">{tokens(t.tokens)}</td>
                  <td className="right num">{money(t.costUsd)}</td>
                  <td className="right num dim">{duration((t.endedAt ?? now) - t.startedAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
        <section>
          <div className="row"><h3 className="section-title caps grow">Closed loops</h3><input className="input overview-filter" type="search" placeholder="Filter" aria-label="Filter closed loops" value={text} onChange={(e) => setText(e.target.value)} /></div>
          {loading && !data && <p className="dim">Loading</p>}
          {data && loops.length === 0 && <p className="dim">{text ? 'No match.' : 'None yet.'}</p>}
          <ul className="list">
            {loops.map((l) => (
              <li key={l.id} className="list-row static">
                <LoopBadge loop={l} size={24} />
                <span className="grow">
                  <span className="ellipsis block" title={l.title}>
                    {l.unitId && snapshot.units.some((u) => u.id === l.unitId) ? <button type="button" className="link" onClick={() => { closePanel(); selectUnit(l.unitId!, { fly: true }) }}>{loopOwner(l, snapshot)}</button> : <b>{loopOwner(l, snapshot)}</b>} {l.title}
                  </span>
                  <span className="faint">{l.resolution ? `${HOW[l.resolution.how]}${l.resolution.by === 'agent' ? ' without you' : ''}` : 'Closed'}{l.resolution?.note && `: ${l.resolution.note}`}{l.closedAt && `, open for ${duration(l.closedAt - l.openedAt)}`}</span>
                </span>
                <span className="faint num nowrap">{l.closedAt && age(l.closedAt, now)}</span>
              </li>
            ))}
          </ul>
        </section>
      </div>
    </Screen>
  )
}
