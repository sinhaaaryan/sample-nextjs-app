import type { EngineId, Hex, ImageInput, Stance } from '@shared/types'
import { useState } from 'react'
import { closePanel, dispatch, message, selectUnit, toast, useRealm } from '../../store'
import { STANCE_LABEL, STANCES } from '../lib/format'
import { imageFiles, imageUrl, readImage } from '../lib/images'
import { SQUAD_MAX, squadNote, squadOrders } from '../lib/squad'
import { engineProblem, engineUsable } from '../TopBar'
import { EngineMark } from '../ui/Crest'
import { useQuery } from '../ui/hooks'
import { Icon } from '../ui/Icon'
import { Screen } from '../ui/Screen'

export function NewUnit({ cityId: initialCity, hex }: { cityId?: string; hex?: Hex }) {
  const snapshot = useRealm((s) => s.snapshot)!
  const { cities, engines, settings, demo } = snapshot
  const choices = engines.filter((e) => demo || e.id !== 'sim')
  const [cityId, setCityId] = useState(initialCity ?? cities[0]?.id ?? '')
  const [engine, setEngine] = useState<EngineId>(() => {
    const preferred = choices.find((e) => e.id === settings.defaultEngine)
    return (preferred && engineUsable(preferred) ? preferred : (choices.find(engineUsable) ?? choices[0]))?.id ?? settings.defaultEngine
  })
  const [model, setModel] = useState('')
  const [effort, setEffort] = useState('')
  const [stance, setStance] = useState<Stance>(settings.defaultStance)
  const [count, setCount] = useState(1)
  const [name, setName] = useState('')
  const [order, setOrder] = useState('')
  const [images, setImages] = useState<ImageInput[]>([])
  const [ownWorktree, setOwnWorktree] = useState<boolean>()
  const [sending, setSending] = useState(false)

  const city = cities.find((c) => c.id === cityId)
  const features = useQuery('features', cityId ? { engine, cityId } : null)
  const chosenModel = features.data?.models.find((m) => (model ? m.id === model : m.isDefault))
  const stances = features.data?.stances.filter((s) => s.available) ?? STANCES.map((id) => ({ id, description: '', nativeName: '' }))
  const chosenStance = stances.find((s) => s.id === stance) ?? stances[0]
  // Several agents in one directory trip over each other, so a squad gets worktrees unless told not to.
  const worktree = !!city?.git && (ownWorktree ?? count > 1)

  const attach = async (files: File[]) => {
    try {
      const read = await Promise.all(files.map(readImage))
      setImages((old) => [...old, ...read].slice(0, 10))
    } catch (e) {
      toast('error', message(e))
    }
  }

  const submit = async () => {
    if (!city || sending) return
    setSending(true)
    let first: string | undefined
    let made = 0
    const config = { model: model || undefined, effort: effort || undefined, stance: chosenStance?.id ?? stance }
    for (const [i, text] of squadOrders(order, count).entries()) {
      const result = await dispatch({
        type: 'unit.spawn', cityId, engine, config, worktree, via: 'text', order: text,
        images: images.length ? images : undefined,
        name: count === 1 && name.trim() ? name.trim() : undefined,
        hex: i === 0 ? hex : undefined,
      })
      if (!result.ok) break
      made++
      first ??= result.data.unitId
    }
    setSending(false)
    if (made < count) return setCount(count - made)
    closePanel()
    if (first) selectUnit(first, { fly: true })
  }

  return (
    <Screen
      title={count === 1 ? 'New unit' : `New squad of ${count}`}
      footer={
        <>
          <span className="grow dim">{squadNote(order, count)}</span>
          <button type="button" className="btn" onClick={closePanel}>Cancel</button>
          <button type="submit" form="new-unit" className="btn btn-primary" disabled={!city || sending}>{sending ? 'Sending out' : count === 1 ? 'Send it out' : `Send out ${count} units`}</button>
        </>
      }
    >
      <form id="new-unit" className="form-grid" onSubmit={(e) => { e.preventDefault(); void submit() }}>
        <label className="field span">
          <span className="label">{count === 1 ? 'First order' : 'First orders, one line per unit or one for all'}<span className="faint"> (optional)</span></span>
          <textarea
            className="input" rows={count > 1 ? Math.max(4, count) : 4} data-autofocus autoFocus value={order} placeholder="What should it do?" onChange={(e) => setOrder(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void submit() } }}
            onPaste={(e) => { const found = imageFiles(e.clipboardData.files); if (found.length) { e.preventDefault(); void attach(found) } }}
          />
          <span className="help">⌘Enter sends it out. Paste images to attach them.</span>
        </label>
        {images.length > 0 && (
          <ul className="attached span">
            {images.map((img, i) => <li key={i}><img src={imageUrl(img)} alt={img.name ?? `Image ${i + 1}`} /><button type="button" aria-label="Remove image" onClick={() => setImages(images.filter((_, j) => j !== i))}><Icon name="close" size={11} /></button></li>)}
          </ul>
        )}
        <fieldset className="field span">
          <legend className="label">Engine</legend>
          <div className="choice-row">
            {choices.map((e) => (
              <label key={e.id} className="choice" data-off={!engineUsable(e) || undefined}>
                <input type="radio" name="engine" value={e.id} checked={engine === e.id} disabled={!engineUsable(e)} onChange={() => { setEngine(e.id); setModel(''); setEffort('') }} />
                <EngineMark engine={e.id} size={17} />
                <span><b>{e.name}</b><span className="block faint">{engineUsable(e) ? (e.version ?? 'Ready') : engineProblem(e)}</span></span>
              </label>
            ))}
          </div>
        </fieldset>
        <label className="field">
          <span className="label">Model</span>
          <select className="select" value={model} onChange={(e) => { setModel(e.target.value); setEffort('') }}>
            <option value="">{features.loading ? 'Loading models' : 'The engine’s default'}</option>
            {features.data?.models.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
          </select>
          <span className="help">{features.error ?? chosenModel?.description ?? ' '}</span>
        </label>
        <label className="field">
          <span className="label">Effort</span>
          <select className="select" value={effort} disabled={!chosenModel?.efforts?.length} onChange={(e) => setEffort(e.target.value)}>
            <option value="">{chosenModel?.efforts?.length ? 'Default' : 'Not adjustable'}</option>
            {chosenModel?.efforts?.map((x) => <option key={x} value={x}>{x}</option>)}
          </select>
        </label>
        <label className="field">
          <span className="label">Stance</span>
          <select className="select" value={chosenStance?.id} onChange={(e) => setStance(e.target.value as Stance)}>
            {stances.map((s) => <option key={s.id} value={s.id}>{STANCE_LABEL[s.id]}</option>)}
          </select>
          <span className="help">{chosenStance?.description || 'How much it may do without asking'}</span>
        </label>
        <label className="field">
          <span className="label">City</span>
          <select className="select" value={cityId} onChange={(e) => setCityId(e.target.value)}>
            {cities.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </label>
        <div className="field">
          <span className="label" id="count-label">How many</span>
          <div className="stepper" role="group" aria-labelledby="count-label">
            <button type="button" className="btn" aria-label="One fewer" disabled={count <= 1} onClick={() => setCount(count - 1)}>−</button>
            <output className="num">{count}</output>
            <button type="button" className="btn" aria-label="One more" disabled={count >= SQUAD_MAX} onClick={() => setCount(count + 1)}>+</button>
          </div>
        </div>
        <label className="field">
          <span className="label">Name<span className="faint"> (optional)</span></span>
          <input className="input" value={count === 1 ? name : ''} maxLength={40} disabled={count > 1} placeholder={count > 1 ? 'Named for you' : 'Picked for you'} onChange={(e) => setName(e.target.value)} />
        </label>
        <label className="check span">
          <input type="checkbox" checked={worktree} disabled={!city?.git} onChange={(e) => setOwnWorktree(e.target.checked)} />
          <span>{count === 1 ? 'Give it its own git worktree' : 'Give each its own git worktree'}<span className="help block">{city?.git ? 'A separate copy of the files on its own branch, so units do not get in each other’s way.' : 'Only in a git repository.'}</span></span>
        </label>
      </form>
    </Screen>
  )
}
