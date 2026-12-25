import type { FileDiff } from '@shared/types'
import { reveal } from '@shared/util'
import { memo, useMemo, useState } from 'react'
import { parsePatch } from '../lib/diff'
import { AgentText } from './AgentText'
import { Icon } from './Icon'
import './diff.css'

const PAGE = 400

export function DiffStat({ insertions, deletions }: { insertions: number; deletions: number }) {
  return (
    <span className="num diff-stat">
      <span className="stats-add">+{insertions}</span> <span className="stats-del">−{deletions}</span>
    </span>
  )
}

const STATUS: Record<FileDiff['status'], string> = { added: 'new', modified: 'edited', deleted: 'deleted', renamed: 'renamed' }

/** One file. Long ones show their start first, so a generated file cannot freeze the window. */
export const DiffFile = memo(function DiffFile({ diff, open: initiallyOpen = true }: { diff: FileDiff; open?: boolean }) {
  const [open, setOpen] = useState(initiallyOpen)
  const [limit, setLimit] = useState(PAGE)
  const lines = useMemo(() => (open ? parsePatch(diff.patch) : []), [open, diff.patch])
  return (
    <section className="diff-file">
      <button type="button" className="diff-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className={`chev${open ? ' open' : ''}`}><Icon name="right" size={13} /></span>
        <span className="mono diff-path" title={reveal(diff.path)}><bdi><AgentText text={diff.path} /></bdi></span>
        <span className="faint diff-status">{STATUS[diff.status]}</span>
        <DiffStat insertions={diff.insertions} deletions={diff.deletions} />
      </button>
      {open && (
        <div className="diff-body selectable">
          {lines.length === 0 && <div className="diff-none">{diff.insertions + diff.deletions > 0 ? 'Too long to show here' : 'No text to show'}</div>}
          <div className="diff-lines">
            {lines.slice(0, limit).map((line, i) => (
              <div key={i} className={`diff-line ${line.kind}`}>
                <span className="diff-no">{line.new ?? line.old ?? ''}</span>
                <span className="diff-sign">{line.kind === 'add' ? '+' : line.kind === 'del' ? '−' : ''}</span>
                <span className="diff-text"><AgentText text={line.text || (line.kind === 'hunk' ? '…' : ' ')} /></span>
              </div>
            ))}
          </div>
          {lines.length > limit && (
            <button type="button" className="link diff-more" onClick={() => setLimit(limit + PAGE * 5)}>
              Show {Math.min(PAGE * 5, lines.length - limit)} of {lines.length - limit} more lines
            </button>
          )}
        </div>
      )}
    </section>
  )
})

export function DiffList({ diffs, open }: { diffs: FileDiff[]; open?: boolean }) {
  return <div className="diff-list">{diffs.map((d) => <DiffFile key={d.path} diff={d} open={open} />)}</div>
}
