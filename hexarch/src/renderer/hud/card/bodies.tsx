import type { Loop, PendingRequest, Question, RequestResponse, Unit } from '@shared/types'
import { reveal } from '@shared/util'
import { useEffect, useRef, useState, type FormEvent, type RefObject } from 'react'
import { dispatch, ensureTranscript, toast, useRealm } from '../../store'
import { formAnswers, formFields, isAnswered, missingField, pickOption, toAnswers, typeAnswer, type QuestionDraft } from '../lib/answers'
import { age, duration, plural, tokens } from '../lib/format'
import { lastTool, lastWords } from '../lib/transcript'
import { AgentCode, AgentText } from '../ui/AgentText'
import { Cost } from '../ui/Cost'
import { DiffList, DiffStat } from '../ui/DiffView'
import { usePressGuard, useQuery } from '../ui/hooks'
import { Icon } from '../ui/Icon'
import { Markdown } from '../ui/Markdown'
import type { CardKeys } from './keys'
import { TodoList } from '../TodoList'

type RequestOf<K extends PendingRequest['kind']> = Extract<PendingRequest, { kind: K }>
type BodyKeys = RefObject<Partial<CardKeys>>

export function copy(text: string): void {
  navigator.clipboard.writeText(text).then(() => toast('done', 'Copied'), () => toast('error', 'Could not copy'))
}

export function CommandLine({ text, prompt = '$' }: { text: string; prompt?: string }) {
  return (
    <div className="command-line">
      <span className="faint" aria-hidden="true">{prompt}</span>
      <AgentCode text={text} />
      <button type="button" className="icon-btn" style={{ width: 20, height: 20 }} onClick={() => copy(text)} aria-label="Copy" title="Copy"><Icon name="copy" size={14} /></button>
    </div>
  )
}

export function PermissionBody({ request, unit }: { request: RequestOf<'permission'>; unit?: Unit }) {
  const { tool } = request
  const escort = unit?.escorts.find((e) => e.id === request.escortId)
  const elsewhere = tool.cwd && tool.cwd !== unit?.cwd ? tool.cwd : undefined
  const showInput = !tool.command && !tool.diffs?.length && tool.input !== undefined
  return (
    <>
      <p className="ask-title"><AgentText text={request.title} /></p>
      {escort && <p className="dim">Asked by its subagent <AgentText text={`${escort.name}: ${escort.task}`} /></p>}
      {tool.command && <CommandLine text={tool.command} />}
      {elsewhere && <p className="row dim"><Icon name="folder" size={14} /> <span className="mono cwd"><AgentText text={elsewhere} /></span></p>}
      {request.reason && <p className="reason selectable"><AgentText text={request.reason} /></p>}
      {tool.diffs && tool.diffs.length > 0 && <DiffList diffs={tool.diffs} open={tool.diffs.length <= 4} />}
      {showInput && <InputTable name={tool.name} input={tool.input} />}
    </>
  )
}

/** The raw arguments of a tool this app has no special view for. */
export function InputTable({ name, input }: { name: string; input: unknown }) {
  const show = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v, null, 2))
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return <div className="raw raw-full"><AgentCode text={show(input) ?? ''} /></div>
  return (
    <table className="input-table selectable">
      <caption className="mono"><AgentText text={name} /></caption>
      <tbody>
        {Object.entries(input).map(([key, value]) => <tr key={key}><th scope="row"><AgentText text={key} /></th><td className="mono"><AgentCode text={show(value) ?? ''} /></td></tr>)}
      </tbody>
    </table>
  )
}

export function PlanBody({ request }: { request: RequestOf<'plan'> }) {
  return <Markdown text={reveal(request.plan)} />
}

interface QuestionProps {
  request: RequestOf<'question'>
  keys: BodyKeys
  onDone(answers: NonNullable<RequestResponse['answers']>): void
}

/** One question at a time. Picking an option of a single choice moves on; the last one sends. */
export function QuestionBody({ request, keys, onDone }: QuestionProps) {
  const { questions } = request
  const [draft, setDraft] = useState<QuestionDraft>({})
  const [step, setStep] = useState(0)
  const [shown, setShown] = useState<string>()
  const own = useRef<HTMLInputElement>(null)
  const question = questions[step]
  const { armed, guard } = usePressGuard(step)

  const advance = (next: QuestionDraft) => {
    const after = questions.findIndex((q, i) => i > step && !isAnswered(next, q))
    const open = after !== -1 ? after : questions.findIndex((q) => !isAnswered(next, q))
    if (open === -1) return onDone(toAnswers(next, questions))
    setShown(undefined)
    setStep(open)
  }

  const pick = (q: Question, index: number) => {
    const option = q.options[index]
    if (!option || !armed()) return
    const next = pickOption(draft, q, option.label)
    setDraft(next)
    setShown(option.label)
    if (!q.multiSelect) advance(next)
  }

  const canContinue = !!question && isAnswered(draft, question)
  useEffect(() => {
    if (!question) return
    keys.current = {
      pick: (n) => pick(question, n - 1),
      reply: question.allowText ? () => own.current?.focus() : undefined,
      enter: () => {
        if (!canContinue) return false
        if (armed()) advance(draft)
        return true
      },
    }
    return () => { keys.current = {} }
  })

  if (!question) return <p><AgentText text={request.title} /></p>
  const answer = draft[question.id]
  const previewed = question.options.find((o) => o.preview && o.label === shown) ?? question.options.find((o) => o.preview)
  const last = questions.every((q, i) => i === step || isAnswered(draft, q))

  return (
    <div className="question" {...guard}>
      {questions.length > 1 && (
        <div className="question-tabs">
          {questions.map((q, i) => (
            <button key={q.id} type="button" className="question-tab" aria-current={i === step} onClick={() => setStep(i)}>
              {isAnswered(draft, q) ? <Icon name="check" size={13} /> : <span className="num">{i + 1}.</span>} {q.header ? <AgentText text={q.header} /> : `Question ${i + 1}`}
            </button>
          ))}
        </div>
      )}
      <p className="ask-title"><AgentText text={question.text} /></p>
      {question.multiSelect && <p className="dim">Pick as many as you like, then press Enter.</p>}
      <ol className="answers">
        {question.options.map((o, i) => {
          const chosen = answer?.labels.includes(o.label) ?? false
          return (
            <li key={o.label}>
              <button
                type="button" className="answer answer-tall" data-chosen={chosen} aria-pressed={chosen}
                onClick={() => pick(question, i)} onMouseEnter={() => o.preview && setShown(o.label)} onFocus={() => o.preview && setShown(o.label)}
              >
                <span className="kbd">{i + 1}</span>
                <span className="grow">
                  <span className="answer-label"><AgentText text={o.label} /></span>
                  {o.description && <span className="answer-description"><AgentText text={o.description} /></span>}
                </span>
                {chosen && <Icon name="check" size={16} />}
              </button>
            </li>
          )
        })}
      </ol>
      {previewed && <figure><figcaption className="help"><AgentText text={previewed.label} /></figcaption><div className="raw raw-full"><AgentCode text={previewed.preview ?? ''} /></div></figure>}
      {(question.allowText || question.multiSelect) && (
        <form className="reply" onSubmit={(e) => { e.preventDefault(); if (canContinue) advance(draft) }}>
          {question.allowText && (
            <input
              ref={own} className="input" type={question.secret ? 'password' : 'text'} autoComplete="off" value={answer?.text ?? ''}
              placeholder={question.options.length ? 'Or type your own answer' : 'Type your answer'} aria-label="Your own answer"
              onChange={(e) => setDraft(typeAnswer(draft, question, e.target.value))}
            />
          )}
          {canContinue ? <button type="submit" className="btn btn-primary">{last ? 'Send answer' : 'Next question'}</button> : question.allowText && <span className="kbd reply-key" aria-hidden="true">R</span>}
        </form>
      )}
    </div>
  )
}

interface FormProps {
  request: RequestOf<'form'>
  keys: BodyKeys
  onDone(response: RequestResponse): void
}

export function FormBody({ request, keys, onDone }: FormProps) {
  const fields = formFields(request.schema)
  const [values, setValues] = useState<Record<string, string | boolean>>({})
  const form = useRef<HTMLFormElement>(null)
  const { guard } = usePressGuard()
  const missing = missingField(fields, values)
  const accept = () => { if (!missing) onDone(fields.length ? { optionId: 'accept', answers: formAnswers(fields, values) } : { optionId: 'accept' }) }
  const decline = () => onDone({ optionId: 'decline' })

  useEffect(() => {
    keys.current = { pick: (n) => (n === 1 ? accept() : n === 2 ? decline() : undefined), enter: () => (accept(), true) }
    return () => { keys.current = {} }
  })
  useEffect(() => form.current?.querySelector<HTMLElement>('input, select')?.focus(), [])

  return (
    <form className="request-form" ref={form} {...guard} onSubmit={(e: FormEvent) => { e.preventDefault(); accept() }}>
      <p className="ask-title"><AgentText text={request.title} /></p>
      <div className="selectable"><AgentText text={request.message} /></div>
      {request.url && (
        <div className="command-line">
          <AgentCode text={request.url} />
          <button type="button" className="btn" onClick={() => void window.hexarch.openExternal(request.url!)}><Icon name="external" size={14} /> Open in browser</button>
        </div>
      )}
      {fields.map((f) => {
        const value = values[f.name] ?? f.initial
        const set = (v: string | boolean) => setValues({ ...values, [f.name]: v })
        return f.type === 'boolean' ? (
          <label key={f.name} className="check">
            <input type="checkbox" checked={value === true} onChange={(e) => set(e.target.checked)} />
            <span><AgentText text={f.label} />{f.description && <span className="help"><br /><AgentText text={f.description} /></span>}</span>
          </label>
        ) : (
          <label key={f.name} className="field">
            <span className="label"><AgentText text={f.label} />{!f.required && <span className="faint"> (optional)</span>}</span>
            {f.type === 'select' ? (
              <select className="select" value={String(value)} onChange={(e) => set(e.target.value)}>
                <option value="" disabled={f.required}>Choose</option>
                {f.options?.map((o) => <option key={o.value} value={o.value}>{reveal(o.label)}</option>)}
              </select>
            ) : (
              <input className="input" type={f.type} step="any" value={String(value)} onChange={(e) => set(e.target.value)} />
            )}
            {f.description && <span className="help"><AgentText text={f.description} /></span>}
          </label>
        )
      })}
      <div className="row">
        <button type="submit" className="btn btn-primary" disabled={!!missing}>{fields.length ? 'Send' : 'Done, continue'}</button>
        <button type="button" className="btn" onClick={decline}>Decline</button>
        {missing && <span className="faint">{missing.label} is needed</span>}
      </div>
    </form>
  )
}

function useTranscript(unit: Unit | undefined) {
  const id = unit?.id
  useEffect(() => { if (id) ensureTranscript(id) }, [id])
  return useRealm((s) => (id ? s.transcripts[id]?.items : undefined))
}

/** A finished turn: what the unit said last, in full. */
export function ProseBody({ loop, unit }: { loop: Loop; unit?: Unit }) {
  const items = useTranscript(unit)
  const words = items && lastWords(items)
  const end = items?.findLast((i) => i.type === 'turn-end')
  return (
    <>
      {unit?.objective && loop.kind === 'report' && <p className="card-objective"><span className="dim">You asked</span> {unit.objective}</p>}
      <Markdown text={words ?? loop.detail} />
      {end?.type === 'turn-end' && loop.kind === 'report' && (
        <p className="faint num">
          {[end.durationMs !== undefined && `Took ${duration(end.durationMs)}`, end.tokens && `${tokens(end.tokens)} tokens`].filter(Boolean).join(', ')}
          {end.costUsd !== undefined && <>, <Cost usd={end.costUsd} /></>}
        </p>
      )}
    </>
  )
}

export function UnfinishedBody({ loop, unit }: { loop: Loop; unit?: Unit }) {
  const items = useTranscript(unit)
  const words = items && lastWords(items)
  return (
    <>
      <p className="ask-title"><AgentText text={loop.title} /></p>
      {unit && unit.todos.length > 0 && <TodoList todos={unit.todos} />}
      {words ? <Markdown text={words} /> : <p>{loop.detail}</p>}
    </>
  )
}

export function StalledBody({ loop, unit, now }: { loop: Loop; unit?: Unit; now: number }) {
  const tool = lastTool(useTranscript(unit) ?? [])
  return (
    <>
      <p className="ask-title"><AgentText text={loop.title} /></p>
      <p>{loop.detail}</p>
      {unit && <p className="dim">Last sign of life {age(unit.lastActivityAt, now) === 'now' ? 'just now' : `${age(unit.lastActivityAt, now)} ago`}{unit.activity && `: ${unit.activity}`}</p>}
      {tool?.status === 'running' && (tool.kind === 'command' ? <CommandLine text={tool.title} /> : <p className="mono">{tool.title}</p>)}
      {tool?.output && <pre className="raw selectable">{tool.output.split('\n').slice(-12).join('\n')}</pre>}
    </>
  )
}

export function ErrorBody({ loop, unit }: { loop: Loop; unit?: Unit }) {
  const engine = useRealm((s) => s.snapshot?.engines.find((e) => e.id === unit?.engine))
  const text = unit?.error ?? loop.detail
  return (
    <>
      <p className="ask-title"><AgentText text={loop.title} /></p>
      <pre className="raw raw-error selectable">{text}</pre>
      {loop.detail !== text && <p>{loop.detail}</p>}
      {engine?.problem && <p>{engine.problem}</p>}
      {engine?.fix && (
        <>
          <p className="dim">Run this in a terminal, then check again:</p>
          <CommandLine text={engine.fix} />
          <div><button type="button" className="btn" onClick={() => void dispatch({ type: 'engines.probe' })}><Icon name="refresh" size={14} /> Check {engine.name} again</button></div>
        </>
      )}
    </>
  )
}

interface ChangesProps {
  loop: Loop
  unit?: Unit
  committing: boolean
  /** What was typed before the commit was refused. */
  draft: string
  onCommit(message: string, state: string): void
}

const LISTED = 20

export function ChangesBody({ loop, unit, committing, draft, onCommit }: ChangesProps) {
  // The detail counts files and lines, so it differs when they do.
  const { data, error, loading, reload } = useQuery('diff', { cityId: loop.cityId, unitId: loop.unitId }, loop.detail)
  const [all, setAll] = useState(false)
  const files = data?.files ?? []
  const total = files.reduce((sum, d) => ({ insertions: sum.insertions + d.insertions, deletions: sum.deletions + d.deletions }), { insertions: 0, deletions: 0 })
  return (
    <>
      <p className="ask-title"><AgentText text={loop.title} /></p>
      {committing && <CommitForm initial={draft || unit?.objective} state={data?.state} onCommit={onCommit} />}
      {error && <p className="error-note">{error} <button type="button" className="link" onClick={reload}>Try again</button></p>}
      {loading && !data && <p className="faint">Reading the changes</p>}
      {data && (
        <>
          <p className="row">
            <span>{plural(files.length, 'file')}</span> <DiffStat {...total} />
            {files.length > LISTED && !all && <span className="dim">The first {LISTED} are listed. <button type="button" className="link" onClick={() => setAll(true)}>List all {files.length}</button></span>}
          </p>
          <DiffList diffs={all ? files : files.slice(0, LISTED)} open={files.length <= 2} />
        </>
      )}
    </>
  )
}

interface CommitProps {
  initial?: string
  /** Names the changes on screen. There is nothing to agree to until they are. */
  state: string | undefined
  onCommit(message: string, state: string): void
}

export function CommitForm({ initial = '', state, onCommit }: CommitProps) {
  const [message, setMessage] = useState(initial)
  const ref = useRef<HTMLTextAreaElement>(null)
  useEffect(() => { ref.current?.focus(); ref.current?.select() }, [])
  const { armed, guard } = usePressGuard(state)
  const ready = message.trim() !== '' && state !== undefined
  const commit = () => { if (ready && armed()) onCommit(message.trim(), state) }
  return (
    <div className="commit-form" {...guard}>
      <label className="field">
        <span className="label">Commit message</span>
        <textarea
          ref={ref} className="input" rows={3} value={message} onChange={(e) => setMessage(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); commit() } }}
        />
      </label>
      <div className="row"><button type="button" className="btn btn-primary" disabled={!ready} onClick={commit}>Commit all changes</button></div>
    </div>
  )
}
