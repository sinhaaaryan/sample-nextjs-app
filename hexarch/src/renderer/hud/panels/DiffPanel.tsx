import { reveal } from '@shared/util'
import { useState } from 'react'
import { closePanel, dispatch } from '../../store'
import { CommitForm } from '../card/bodies'
import { plural } from '../lib/format'
import { AgentText } from '../ui/AgentText'
import { DiffFile, DiffStat } from '../ui/DiffView'
import { useCity, useQuery, useUnit } from '../ui/hooks'
import { Icon } from '../ui/Icon'
import { Screen } from '../ui/Screen'

export function DiffPanel({ cityId, unitId, commit: commitNow = false }: { cityId: string; unitId?: string; commit?: boolean }) {
  const city = useCity(cityId)
  const unit = useUnit(unitId)
  const { data: diff, error, loading, reload } = useQuery('diff', { cityId, unitId }, city?.git?.changedFiles)
  const [committing, setCommitting] = useState(commitNow)
  const data = diff?.files
  const total = (data ?? []).reduce((s, d) => ({ insertions: s.insertions + d.insertions, deletions: s.deletions + d.deletions }), { insertions: 0, deletions: 0 })
  const commit = async (message: string, state: string) => {
    if ((await dispatch({ type: 'city.commit', cityId, unitId, message, state })).ok) closePanel()
    else reload()
  }
  const jump = (path: string) => document.getElementById(`file:${path}`)?.scrollIntoView({ block: 'start' })
  return (
    <Screen
      title="Uncommitted changes" size="full"
      subtitle={<>{unit ? `${unit.name}’s worktree, ${unit.worktree?.branch}` : city?.name}{data && data.length > 0 && <>, {plural(data.length, 'file')} <DiffStat {...total} /></>}</>}
      tools={
        <>
          <button type="button" className="icon-btn" aria-label="Refresh" title="Refresh" onClick={reload}><Icon name="refresh" size={16} /></button>
          {!!data?.length && !committing && <button type="button" className="btn btn-primary" onClick={() => setCommitting(true)}>Commit</button>}
        </>
      }
    >
      {committing && <div className="diff-commit"><CommitForm initial={unit?.objective} state={diff?.state} onCommit={(message, state) => void commit(message, state)} /></div>}
      {error && <p className="error-note">{error}</p>}
      {loading && !data && <p className="empty-note">Reading the changes</p>}
      {data?.length === 0 && <p className="empty-note">No uncommitted changes.</p>}
      {!!data?.length && (
        <div className="diff-layout">
          <nav aria-label="Changed files">
            {data.map((d) => <button key={d.path} type="button" className="popup-item" title={reveal(d.path)} onClick={() => jump(d.path)}><span className="mono diff-path"><bdi><AgentText text={d.path} /></bdi></span><DiffStat insertions={d.insertions} deletions={d.deletions} /></button>)}
          </nav>
          <div className="diff-list">{data.map((d) => <div key={d.path} id={`file:${d.path}`}><DiffFile diff={d} open={data.length <= 30} /></div>)}</div>
        </div>
      )}
    </Screen>
  )
}
