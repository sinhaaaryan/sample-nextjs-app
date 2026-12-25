import { currentLoops, focusLoop, pressTurnButton, useRealm } from '../../store'
import { COST_NOTE, money, plural } from '../lib/format'

const RAYS = Array.from({ length: 19 }, (_, i) => (i * Math.PI) / 18)

/** Where the walk ends: nothing left that needs you. */
export function AllClear() {
  const snapshot = useRealm((s) => s.snapshot)!
  const handled = useRealm((s) => s.handled)
  const chores = currentLoops({ snapshot, handled })
  const { turn, units } = snapshot
  const working = units.filter((u) => u.status === 'working').length
  // The last answer may still be on its way to being counted.
  const closed = Math.max(turn.loopsClosed, handled.size)
  return (
    <section className="all-clear frame" role="status" aria-label="Every loop is closed">
      <svg className="sunburst" viewBox="0 0 400 118" aria-hidden="true" fill="none">
        {RAYS.map((a, i) => {
          const reach = i % 2 ? 84 : 108
          return (
            <line key={i} x1={200 - Math.cos(a) * 34} y1={116 - Math.sin(a) * 34} x2={200 - Math.cos(a) * reach * 1.5} y2={116 - Math.sin(a) * reach}
              strokeWidth={i % 2 ? 1 : 2} strokeOpacity={i % 2 ? 0.55 : 0.9} style={{ animationDelay: `${Math.abs(9 - i) * 28}ms` }} />
          )
        })}
        <path d="M172 116a28 28 0 0 1 56 0" stroke="var(--brass-200)" strokeWidth="2" />
        <path d="m188 106 9 8 16-19" stroke="var(--work)" strokeWidth="3.500" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
      <hr className="rule" style={{ width: '100%', marginTop: -12 }} />
      <h2 className="caps">All clear</h2>
      <p>Nobody is waiting for you.{working > 0 && ` ${plural(working, 'agent')} still working.`}</p>
      <dl className="clear-stats num">
        <div><dd>{closed}</dd><dt>loops closed</dt></div>
        <div><dd>{turn.ordersGiven}</dd><dt>orders given</dt></div>
        <div title={COST_NOTE}><dd>{money(turn.costUsd)}</dd><dt>est. cost this turn</dt></div>
      </dl>
      <button type="button" className="btn btn-primary" onClick={pressTurnButton}>End turn {turn.number} <span className="kbd">↵</span></button>
      {chores[0] && <button type="button" className="link" onClick={() => focusLoop(chores[0]!)}>{plural(chores.length, 'chore')} can wait, or look now</button>}
    </section>
  )
}
