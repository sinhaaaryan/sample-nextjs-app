import type { Hex } from '@shared/types'
import { useState } from 'react'
import { addTrustedProject, closePanel, message, toast, TRUST_NOTICE, useRealm } from '../../store'
import { AgentText } from '../ui/AgentText'
import { usePressGuard } from '../ui/hooks'
import { Icon } from '../ui/Icon'
import { Screen } from '../ui/Screen'

export async function pickFolder(): Promise<string | null> {
  try {
    return await window.hexarch.pickDirectory()
  } catch (e) {
    toast('error', message(e))
    return null
  }
}

export function FoundCity({ hex }: { hex?: Hex }) {
  const cities = useRealm((s) => s.snapshot!.cities)
  const [path, setPath] = useState('')
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const folder = path.trim().replace(/\/+$/, '')
  const existing = cities.find((c) => c.path === folder)

  // The notice has to have been read before it is agreed to.
  const { armed, guard } = usePressGuard(!!folder && !existing)

  const found = async () => {
    if (!folder || existing || busy || !armed()) return
    setBusy(true)
    await addTrustedProject({ type: 'city.found', path: folder, name: name.trim() || undefined, hex })
    setBusy(false)
  }

  return (
    <Screen
      title="Found a city" size="small"
      footer={
        <>
          <button type="button" className="btn" onClick={closePanel}>Cancel</button>
          <button type="submit" form="found-city" className="btn btn-primary" disabled={!folder || !!existing || busy}>Trust and add project</button>
        </>
      }
    >
      <form id="found-city" className="stack" {...guard} onSubmit={(e) => { e.preventDefault(); void found() }}>
        <p className="dim">A city is a project folder. Units you place there work in it.</p>
        <label className="field">
          <span className="label">Folder</span>
          <span className="row">
            <input className="input mono" data-autofocus value={path} placeholder="/Users/you/projects/app" onChange={(e) => setPath(e.target.value)} />
            <button type="button" className="btn" onClick={() => void pickFolder().then((p) => p && setPath(p))}><Icon name="folder" size={15} /> Choose</button>
          </span>
        </label>
        {folder && !existing && (
          <div className="trust-notice">
            <p className="mono selectable"><AgentText text={folder} /></p>
            <p>{TRUST_NOTICE}</p>
          </div>
        )}
        {existing && <p className="error-note">{existing.name} is already there.</p>}
        <label className="field">
          <span className="label">Name<span className="faint"> (optional)</span></span>
          <input className="input" value={name} maxLength={80} placeholder={folder.split('/').pop() || 'Same as the folder'} onChange={(e) => setName(e.target.value)} />
        </label>
      </form>
    </Screen>
  )
}
