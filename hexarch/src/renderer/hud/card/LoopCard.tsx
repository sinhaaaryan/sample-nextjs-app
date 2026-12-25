import type { RealmCommand } from '@shared/commands'
import type { Loop } from '@shared/types'
import { useEffect, useMemo, useRef, useState } from 'react'
import { answerLoop, cardShown, commitDraft, commitLoop, currentLoops, isArmed, loopDraft, nextLoop, openConversation, openDiff, openPanel, pressTurnButton, setDraft, useRealm, type FocusedLoop } from '../../store'
import { answersFor, replyCommand, replyPrompt, type Answer } from '../lib/answers'
import { age, LOOP_LABEL, WEIGHT_LABEL } from '../lib/format'
import { loopHeadline, needing } from '../lib/loops'
import { LoopBadge } from '../LoopStack'
import { AgentText } from '../ui/AgentText'
import { Crest } from '../ui/Crest'
import { useNow } from '../ui/hooks'
import { Icon } from '../ui/Icon'
import { ChangesBody, ErrorBody, FormBody, PermissionBody, PlanBody, ProseBody, QuestionBody, StalledBody, UnfinishedBody } from './bodies'
import './card.css'
import { cardKeys, type CardKeys } from './keys'

/**
 * One open loop with everything needed to deal with it. Mounted afresh for each loop, so nothing
 * typed or picked for one can reach the next.
 */
export function LoopCard({ focused }: { focused: FocusedLoop }) {
  const { loop, gone } = focused
  const snapshot = useRealm((s) => s.snapshot)!
  const handled = useRealm((s) => s.handled)
  const snoozing = useRealm((s) => s.snoozing)
  const committing = useRealm((s) => s.committing)
  const draft = useRealm((s) => s.drafts[loopDraft(loop)] ?? '')
  const refused = useRealm((s) => s.drafts[commitDraft(loop)] ?? '')
  const now = useNow()
  const card = useRef<HTMLElement>(null)
  const replyRef = useRef<HTMLTextAreaElement>(null)

  const unit = snapshot.units.find((u) => u.id === loop.unitId)
  const city = snapshot.cities.find((c) => c.id === loop.cityId)
  // Kept from when the card opened: the request leaves the snapshot as soon as it is answered.
  const live = unit?.requests.find((r) => r.id === loop.requestId)
  const [request, setRequest] = useState(live)
  if (live && live !== request) setRequest(live)

  const context = { unit, city, request, engines: snapshot.engines, now }
  const answers = answersFor(loop, context)
  const all = currentLoops({ snapshot, handled })
  // Chores are not part of the count until one steps into them.
  const open = loop.weight === 'housekeeping' ? all : needing(all)
  const position = open.findIndex((l) => l.id === loop.id) + 1
  const name = unit?.name ?? city?.name ?? ''
  const prompt = replyPrompt(loop, name, request?.standing)

  useEffect(() => {
    if (focused.shownAt !== undefined) return
    // The first callback runs before the card is painted, the second one after.
    let frame = requestAnimationFrame(() => { frame = requestAnimationFrame(() => cardShown(loop.id)) })
    return () => cancelAnimationFrame(frame)
  }, [focused.shownAt, loop.id])

  const send = (commands: RealmCommand[]) => void (isArmed(focused) && !gone && answerLoop(loop, commands))

  const choose = (answer: Answer) => {
    if (answer.effect.do === 'send') return send(withMessage(answer.effect.commands, draft))
    switch (answer.effect.what) {
      case 'diff': return openDiff(unit?.id, loop.cityId)
      case 'terminal': return unit && openPanel({ kind: 'terminal', unitId: unit.id, mode: 'engine' })
      case 'conversation': return openConversation(unit?.id)
      case 'commit': return useRealm.setState({ committing: true })
    }
  }

  const reply = () => {
    const text = draft.trim()
    const command = replyCommand(loop, text, { unit, request })
    if (!text || !command) return
    send([command])
  }

  // Bodies with controls of their own take over some of these.
  const bodyKeys = useRef<Partial<CardKeys>>({})
  useEffect(() => {
    const keys: CardKeys = {
      pick(n) {
        if (useRealm.getState().snoozing) return snoozeFor(loop, n)
        if (bodyKeys.current.pick) return bodyKeys.current.pick(n)
        const answer = answers[n - 1]
        if (answer) choose(answer)
      },
      reply: () => (bodyKeys.current.reply ?? (() => replyRef.current?.focus()))(),
      enter: () => bodyKeys.current.enter?.() ?? false,
      details: () => openDiff(unit?.id, loop.cityId),
    }
    cardKeys.current = keys
    return () => { if (cardKeys.current === keys) cardKeys.current = null }
  })

  useEffect(() => {
    // A prose question wants prose, and a kept draft wants finishing, so start in the field. Forms have put the focus
    // in their first field. Everything else starts on the card, which also gets it announced.
    if (unit && (loop.kind === 'reply' || draft.trim())) {
      replyRef.current?.focus()
      replyRef.current?.setSelectionRange(draft.length, draft.length)
    } else if (!card.current?.contains(document.activeElement)) card.current?.focus({ preventScroll: true })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return (
    <article className="loop-card frame" data-weight={loop.weight} data-region tabIndex={-1} ref={card} aria-label={loopHeadline(loop, snapshot)}>
      <header className="card-head">
        {unit ? <Crest id={unit.id} name={unit.name} engine={unit.engine} size={46} /> : <LoopBadge loop={loop} size={42} />}
        <div className="grow">
          <h2>{loopHeadline(loop, snapshot)}</h2>
          <p className="card-meta ellipsis">
            <span className="card-kind" data-weight={loop.weight} title={request?.standing ? 'An offer. Nobody is waiting for it.' : WEIGHT_LABEL[loop.weight]}><Icon name={loop.kind} size={13} /> {LOOP_LABEL[loop.kind]}</span>
            <span>{city?.name}</span>
            {unit?.worktree && <span className="mono">{unit.worktree.branch}</span>}
            <span className="num" title={new Date(loop.openedAt).toLocaleString()}>{age(loop.openedAt, now)}</span>
          </p>
        </div>
        <div className="card-nav">
          <button type="button" className="icon-btn" onClick={() => nextLoop(-1)} aria-label="Previous loop" title="Previous loop (Shift+N)"><span className="flip"><Icon name="right" size={16} /></span></button>
          <span className="num" aria-label={`Loop ${position} of ${open.length}`}>{position || '–'}/{open.length}</span>
          <button type="button" className="icon-btn" onClick={() => nextLoop()} aria-label="Next loop" title="Next loop (Tab or N)"><Icon name="right" size={16} /></button>
          <button type="button" className="icon-btn" onClick={() => useRealm.setState({ focused: null })} aria-label="Close card" title="Close the card (Esc)"><Icon name="close" size={15} /></button>
        </div>
      </header>
      <hr className="rule" />

      <div className="card-body">
        {gone && (
          <p className="gone-note" role="status">
            This has closed on its own. <button type="button" className="link" onClick={() => nextLoop()}>Next loop</button>
          </p>
        )}
        {unit?.objective && loop.kind !== 'report' && <p className="card-objective"><span className="dim">Working on</span> {unit.objective}</p>}
        {request?.kind === 'permission' && <PermissionBody request={request} unit={unit} />}
        {request?.kind === 'plan' && <PlanBody request={request} />}
        {request?.kind === 'question' && unit && (
          <QuestionBody request={request} keys={bodyKeys} onDone={(answers) => send([{ type: 'unit.respond', unitId: unit.id, requestId: request.id, response: { answers } }])} />
        )}
        {request?.kind === 'form' && unit && (
          <FormBody request={request} keys={bodyKeys} onDone={(response) => send([{ type: 'unit.respond', unitId: unit.id, requestId: request.id, response }])} />
        )}
        {loop.requestId && !request && <p><AgentText text={loop.detail} /></p>}
        {(loop.kind === 'report' || loop.kind === 'reply') && <ProseBody loop={loop} unit={unit} />}
        {loop.kind === 'unfinished' && <UnfinishedBody loop={loop} unit={unit} />}
        {loop.kind === 'stalled' && <StalledBody loop={loop} unit={unit} now={now} />}
        {loop.kind === 'error' && <ErrorBody loop={loop} unit={unit} />}
        {loop.kind === 'changes' && (
          <ChangesBody loop={loop} unit={unit} committing={committing} draft={refused} onCommit={(message, state) => void (!gone && commitLoop(loop, message, state))} />
        )}
      </div>

      <footer className="card-foot">
        {request?.kind === 'permission' && !!request.tool.warnings?.length && (
          <ul className="warnings">
            {request.tool.warnings.map((warning) => <li key={warning}><Icon name="error" size={15} /> <span><AgentText text={warning} /></span></li>)}
          </ul>
        )}
        {committing && loop.kind === 'changes' ? null : (
          answers.length > 0 && !gone && (
            <ol className="answers">
              {answers.map((answer, i) => (
                <li key={answer.id}>
                  <button type="button" className="answer" data-tone={answer.tone} onClick={() => choose(answer)} disabled={snoozing}>
                    <span className="kbd">{i + 1}</span>
                    <span className="answer-label"><AgentText text={answer.label} /></span>
                    {answer.detail && <span className={`answer-detail${request ? '' : ' ellipsis'}`} title={answer.detail}><AgentText text={answer.detail} /></span>}
                  </button>
                </li>
              ))}
            </ol>
          )
        )}
        {unit && (
          <div className="reply">
            <label className="sr-only" htmlFor="card-reply">{prompt.label}</label>
            <textarea
              id="card-reply" ref={replyRef} className="input" rows={1} value={draft} placeholder={`${prompt.label}…`}
              onChange={(e) => setDraft(loopDraft(loop), e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault()
                  if (e.repeat) return
                  if (draft.trim()) reply()
                  else pressTurnButton()
                } else if (e.key === 'Tab' && !e.shiftKey && !draft) {
                  e.preventDefault()
                  nextLoop()
                }
              }}
            />
            {draft.trim() ? (
              <button type="button" className="btn btn-primary" onClick={reply}>Send</button>
            ) : loop.kind !== 'question' && (
              <span className="kbd reply-key" aria-hidden="true">R</span>
            )}
          </div>
        )}
        {snoozing ? <SnoozeRow loop={loop} /> : (
          <div className="card-links">
            <button type="button" className="card-link" onClick={() => useRealm.setState({ snoozing: true })}><span className="kbd">S</span> Snooze</button>
            {unit && <button type="button" className="card-link" onClick={() => openConversation(unit.id)}><span className="kbd">C</span> Open conversation</button>}
            <button type="button" className="card-link" onClick={() => openDiff(unit?.id, loop.cityId)}><span className="kbd">D</span> All changes</button>
            {request?.standing && answers.length === 0 && <button type="button" className="card-link" onClick={() => send([{ type: 'loop.close', loopId: loop.id }])}>Dismiss</button>}
          </div>
        )}
      </footer>
    </article>
  )
}

const SNOOZES = [
  { label: '10 minutes', snooze: () => ({ until: Date.now() + 10 * 60_000 }) },
  { label: '1 hour', snooze: () => ({ until: Date.now() + 60 * 60_000 }) },
  { label: 'Next turn', snooze: () => ({ untilTurn: (useRealm.getState().snapshot?.turn.number ?? 0) + 1 }) },
]

function snoozeFor(loop: Loop, n: number): void {
  const choice = SNOOZES[n - 1]
  if (choice) void answerLoop(loop, [{ type: 'loop.snooze', loopId: loop.id, snooze: choice.snooze() }])
}

function SnoozeRow({ loop }: { loop: Loop }) {
  return (
    <div className="snooze-row" role="group" aria-label="Snooze for">
      <span>Snooze for</span>
      {SNOOZES.map((s, i) => (
        <button key={s.label} type="button" className="card-link" onClick={() => snoozeFor(loop, i + 1)}><span className="kbd">{i + 1}</span> {s.label}</button>
      ))}
      <button type="button" className="card-link" onClick={() => useRealm.setState({ snoozing: false })}><span className="kbd">Esc</span> Keep</button>
    </div>
  )
}

/** Text already typed goes along with a picked option instead of being lost. */
function withMessage(commands: RealmCommand[], draft: string): RealmCommand[] {
  const message = draft.trim()
  if (!message) return commands
  return commands.map((c) => (c.type === 'unit.respond' ? { ...c, response: { ...c.response, message } } : c))
}
