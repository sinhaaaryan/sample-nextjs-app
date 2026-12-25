import type { Loop } from '@shared/types'
import { useMemo, useState } from 'react'
import { currentLoops, dispatch, focusLoop, useRealm } from '../store'
import { age, LOOP_LABEL, plural, WEIGHT_LABEL } from './lib/format'
import { loopHeadline, loopSubtitle, needing } from './lib/loops'
import './loopstack.css'
import { AgentText } from './ui/AgentText'
import { useNow } from './ui/hooks'
import { Icon } from './ui/Icon'

export function LoopBadge({ loop, size = 30 }: { loop: Pick<Loop, 'kind' | 'weight'>; size?: number }) {
  return (
    <span className="loop-badge" data-weight={loop.weight} style={{ width: size, height: size }} title={`${LOOP_LABEL[loop.kind]}. ${WEIGHT_LABEL[loop.weight]}`}>
      <Icon name={loop.kind} size={Math.round(size * 0.6)} />
    </span>
  )
}

export function LoopStack() {
  const snapshot = useRealm((s) => s.snapshot)!
  const handled = useRealm((s) => s.handled)
  const focusedId = useRealm((s) => s.focused?.loop.id)
  const now = useNow()
  const [showSnoozed, setShowSnoozed] = useState(false)
  const open = useMemo(() => currentLoops({ snapshot, handled }), [snapshot, handled])
  const snoozed = snapshot.loops.filter((l) => l.state === 'snoozed')
  const count = needing(open).length

  return (
    <section className="loop-stack" aria-label="Open loops" data-region>
      <p className="sr-only" role="status">{count ? `${plural(count, 'loop')} need you` : 'Nothing needs you'}</p>
      <ol>
        {open.map((loop) => (
          <li key={loop.id}>
            <button type="button" className="loop-row" data-weight={loop.weight} aria-current={loop.id === focusedId} onClick={() => focusLoop(loop)}>
              <LoopBadge loop={loop} />
              <span className="loop-text">
                <span className="loop-headline">{loopHeadline(loop, snapshot)}</span>
                <span className="loop-title ellipsis"><AgentText text={loopSubtitle(loop, snapshot)} /></span>
              </span>
              <span className="loop-age num">{age(loop.openedAt, now)}</span>
            </button>
          </li>
        ))}
      </ol>
      {snoozed.length > 0 && (
        <div className="snoozed">
          <button type="button" className="snoozed-toggle" aria-expanded={showSnoozed} onClick={() => setShowSnoozed(!showSnoozed)}>
            <Icon name="clock" size={14} /> {snoozed.length} snoozed
          </button>
          {showSnoozed && (
            <ul>
              {snoozed.map((loop) => (
                <li key={loop.id} className="row">
                  <span className="grow ellipsis" title={loop.title}>{loopHeadline(loop, snapshot)}</span>
                  <span className="faint">{snoozeEnd(loop, now)}</span>
                  <button type="button" className="link" onClick={() => void dispatch({ type: 'loop.wake', loopId: loop.id })}>Wake</button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  )
}

function snoozeEnd(loop: Loop, now: number): string {
  if (!loop.snooze) return ''
  return 'untilTurn' in loop.snooze ? `turn ${loop.snooze.untilTurn}` : age(now, loop.snooze.until)
}
