import type { TranscriptItem } from '@shared/types'
import { createContext, memo, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ensureTranscript, openPanel, useRealm } from '../store'
import { CommandLine, InputTable } from './card/bodies'
import './dock.css'
import { duration, ENGINE_NAME, STATUS_SHORT, statusOf, tokens } from './lib/format'
import { imageUrl } from './lib/images'
import { toRows, type Row } from './lib/transcript'
import { EngineMark } from './ui/Crest'
import { Cost } from './ui/Cost'
import { DiffList, DiffStat } from './ui/DiffView'
import { useUnit } from './ui/hooks'
import { Icon } from './ui/Icon'
import { Markdown } from './ui/Markdown'
import { VirtualList } from './ui/VirtualList'

/** Which rows are unfolded. Lives above the list, because rows leave the DOM as they scroll away. */
const Folds = createContext<{ open: ReadonlySet<string>; toggle(key: string): void }>({ open: new Set(), toggle: () => {} })

function useFold(key: string): [boolean, () => void] {
  const { open, toggle } = useContext(Folds)
  return [open.has(key), () => toggle(key)]
}

export function Dock({ unitId }: { unitId: string }) {
  const unit = useUnit(unitId)
  const transcript = useRealm((s) => s.transcripts[unitId])
  const error = useRealm((s) => s.transcriptErrors[unitId])
  const wide = useRealm((s) => s.dockWide)
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set())
  useEffect(() => ensureTranscript(unitId), [unitId])

  const previous = useRef<Row[]>([])
  const rows = useMemo(() => (previous.current = toRows(transcript?.items ?? [], previous.current)), [transcript])
  const folds = useMemo(() => ({
    open,
    toggle: (key: string) => setOpen((old) => {
      const next = new Set(old)
      if (!next.delete(key)) next.add(key)
      return next
    }),
  }), [open])

  if (!unit) return null
  return (
    <section className="dock frame" aria-label={`Conversation with ${unit.name}`} data-region>
      <header className="dock-head">
        <h2 className="caps ellipsis">{unit.name}</h2>
        <span className="row dim dock-status"><span className="dot" data-state={statusOf(unit)} /> {STATUS_SHORT[statusOf(unit)]}</span>
        <div className="grow" />
        <button type="button" className="icon-btn" aria-label="Open in terminal" title={`Open in ${ENGINE_NAME[unit.engine]}’s own terminal`} onClick={() => openPanel({ kind: 'terminal', unitId, mode: 'engine' })}><Icon name="shell" size={16} /></button>
        <button type="button" className="icon-btn" aria-label="Wide conversation" aria-pressed={wide} title="Wider" onClick={() => useRealm.setState({ dockWide: !wide })}><Icon name="wide" size={15} /></button>
        <button type="button" className="icon-btn" aria-label="Close conversation" title="Close (C)" onClick={() => useRealm.setState({ dock: false })}><Icon name="close" size={16} /></button>
      </header>
      <hr className="rule" />
      {error ? (
        <div className="empty-note"><p className="error-note">{error}</p><button type="button" className="btn" onClick={() => ensureTranscript(unitId)}>Try again</button></div>
      ) : !transcript ? (
        <p className="empty-note">Loading the conversation</p>
      ) : rows.length === 0 ? (
        <p className="empty-note">Nothing said yet. Give {unit.name} its first order below.</p>
      ) : (
        <Folds value={folds}>
          <VirtualList rows={rows} estimate={estimate} render={renderRow} label="Conversation" />
        </Folds>
      )}
    </section>
  )
}

const renderRow = (row: Row) => (row.kind === 'escort' ? <EscortRow row={row} /> : <ItemRow item={row.item} />)

/** Rough heights for rows never rendered; only the scrollbar depends on them. */
function estimate(row: Row): number {
  if (row.kind === 'escort') return 36
  const { item } = row
  if (item.type === 'assistant' || item.type === 'user' || item.type === 'plan') return 30 + Math.ceil(item.text.length / 52) * 21
  return item.type === 'turn-end' || item.type === 'handoff' ? 34 : 28
}

function EscortRow({ row }: { row: Extract<Row, { kind: 'escort' }> }) {
  const [open, toggle] = useFold(row.key)
  const [all, setAll] = useState(false)
  const unitId = useRealm((s) => s.selectedUnitId)
  const escort = useUnit(unitId)?.escorts.find((e) => e.id === row.escortId)
  const shown = all ? row.items : row.items.slice(-40)
  return (
    <div className="c-escort">
      <button type="button" className="c-line" aria-expanded={open} onClick={toggle}>
        <Icon name="agent" size={15} />
        <span className="ellipsis"><b>{escort?.name ?? 'Subagent'}</b> <span className="dim">{escort?.task}</span></span>
        <span className="c-right">{escort?.status === 'working' ? <span className="spinner" /> : null}<span className="faint num">{row.items.length} steps</span><Chevron open={open} /></span>
      </button>
      {open && (
        <div className="c-nested">
          {shown.length < row.items.length && <button type="button" className="link" onClick={() => setAll(true)}>Show {row.items.length - shown.length} earlier steps</button>}
          {shown.map((item) => <ItemRow key={item.id} item={item} />)}
        </div>
      )}
    </div>
  )
}

const Chevron = ({ open }: { open: boolean }) => <span className={`chev${open ? ' open' : ''}`}><Icon name="right" size={12} /></span>

const ItemRow = memo(function ItemRow({ item }: { item: TranscriptItem }) {
  switch (item.type) {
    case 'user':
      return (
        <div className="c-user">
          <p className="c-who">You{item.via === 'voice' && ', by voice'}{item.via === 'backlog' && ', from the backlog'}{item.via === 'queue' && ', queued'}<time className="faint num">{new Date(item.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time></p>
          <LongText text={item.text} id={item.id} />
          {item.images?.map((img, i) => <img key={i} className="c-image" src={imageUrl(img)} alt={img.name ?? 'Attached image'} />)}
        </div>
      )
    case 'assistant':
      return <div className="c-assistant"><Markdown text={item.text} streaming={item.streaming} />{item.streaming && <span className="caret" aria-hidden="true" />}</div>
    case 'thinking': return <Fold id={item.id} label={item.streaming ? 'Thinking' : 'Thought'} busy={item.streaming} preview={item.text.replaceAll('**', '')}><div className="c-thinking selectable"><Markdown text={item.text} streaming={item.streaming} /></div></Fold>
    case 'tool': return <ToolRow item={item} />
    case 'plan': return <div className="c-plan"><p className="c-who">Plan</p><Markdown text={item.text} /></div>
    case 'notice': return <p className="c-notice selectable" data-level={item.level}>{item.text}</p>
    case 'handoff':
      return (
        <Mark id={item.id} label={<><EngineMark engine={item.from} /> {ENGINE_NAME[item.from]} handed over to <EngineMark engine={item.to} /> {ENGINE_NAME[item.to]}</>}>
          {item.brief && <Markdown text={item.brief} />}
        </Mark>
      )
    case 'compaction': return <Mark id={item.id} label="Earlier conversation was summarised to free context">{item.text && <Markdown text={item.text} />}</Mark>
    case 'turn-end': {
      const outcome = { completed: 'Finished', interrupted: 'Interrupted', error: 'Stopped by an error' }[item.outcome]
      const facts = [outcome, item.durationMs !== undefined && duration(item.durationMs), item.tokens && `${tokens(item.tokens)} tokens`].filter(Boolean)
      return <Mark id={item.id} tone={item.outcome} label={<>{facts.join(' · ')}{item.costUsd !== undefined && <> · <Cost usd={item.costUsd} /></>}</>} />
    }
  }
})

/** Pasted logs and files should not bury the conversation. */
function LongText({ text, id }: { text: string; id: string }) {
  const [open, toggle] = useFold(`${id}:text`)
  const long = text.length > 1200
  return (
    <>
      <div className="c-text selectable">{long && !open ? `${text.slice(0, 900)}…` : text}</div>
      {long && <button type="button" className="link" onClick={toggle}>{open ? 'Show less' : `Show all ${text.length.toLocaleString()} characters`}</button>}
    </>
  )
}

function Fold({ id, label, busy, preview, children }: { id: string; label: string; busy?: boolean; preview: string; children: ReactNode }) {
  const [open, toggle] = useFold(id)
  return (
    <div>
      <button type="button" className="c-line c-quiet" aria-expanded={open} onClick={toggle}>
        <Chevron open={open} /> <span className="flex-none">{label}</span>
        {!open && <span className="ellipsis faint">{preview.slice(0, 160)}</span>}
        {busy && <span className="c-right"><span className="spinner" /></span>}
      </button>
      {open && children}
    </div>
  )
}

function Mark({ id, label, tone, children }: { id: string; label: ReactNode; tone?: string; children?: ReactNode }) {
  const [open, toggle] = useFold(id)
  return (
    <div className="c-mark" data-tone={tone}>
      <div className="c-mark-line">
        {children ? <button type="button" className="c-mark-label" aria-expanded={open} onClick={toggle}>{label} <Chevron open={open} /></button> : <span className="c-mark-label num">{label}</span>}
      </div>
      {open && children && <div className="c-mark-body">{children}</div>}
    </div>
  )
}

const OUTPUT_LIMIT = 12_000

function ToolRow({ item }: { item: Extract<TranscriptItem, { type: 'tool' }> }) {
  const [open, toggle] = useFold(item.id)
  const stat = item.diffs?.reduce((s, d) => ({ insertions: s.insertions + d.insertions, deletions: s.deletions + d.deletions }), { insertions: 0, deletions: 0 })
  return (
    <div className="c-tool" data-status={item.status}>
      <button type="button" className="c-line" aria-expanded={open} onClick={toggle} title={item.title}>
        <Icon name={item.kind} size={15} />
        <span className="ellipsis mono">{item.title}</span>
        <span className="c-right">
          {stat && <DiffStat {...stat} />}
          {item.status === 'running' && <span className="spinner" role="img" aria-label="Running" />}
          {item.status === 'done' && item.durationMs !== undefined && item.durationMs >= 1000 && <span className="faint num">{duration(item.durationMs)}</span>}
          {item.status === 'failed' && <span className="stats-del">{item.exitCode !== undefined ? `exit ${item.exitCode}` : 'failed'}</span>}
          {item.status === 'denied' && <span className="stats-del">denied</span>}
          <Chevron open={open} />
        </span>
      </button>
      {open && (
        <div className="c-detail">
          {item.kind === 'command' && <CommandLine text={item.title} />}
          {item.diffs?.length ? <DiffList diffs={item.diffs} /> : item.kind !== 'command' && item.input !== undefined && <InputTable name={item.name} input={item.input} />}
          {item.output && (
            <>
              {item.output.length > OUTPUT_LIMIT && <p className="faint">Last {OUTPUT_LIMIT.toLocaleString()} of {item.output.length.toLocaleString()} characters</p>}
              <pre className="raw selectable">{item.output.slice(-OUTPUT_LIMIT)}</pre>
            </>
          )}
          {!item.output && item.status === 'done' && !item.diffs?.length && <p className="faint">No output</p>}
        </div>
      )}
    </div>
  )
}
