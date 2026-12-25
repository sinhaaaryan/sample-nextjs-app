import type { ImageInput } from '@shared/types'
import { useDeferredValue, useEffect, useMemo, useRef, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent } from 'react'
import { answerLoop, dispatch, message, perform, services, setDraft, toast, useRealm } from '../store'
import { interpret } from '../voice'
import './commandbar.css'
import { imageFiles, imageUrl, readImage } from './lib/images'
import { settles, standingRequest } from './lib/loops'
import { applyCompletion, completionAt, rank, routeText } from './lib/routing'
import { paletteEntries } from './palette'
import { Crest } from './ui/Crest'
import { useFeatures, useQuery, useUnit } from './ui/hooks'
import { Icon, type IconName } from './ui/Icon'

interface Suggestion {
  id: string
  label: string
  hint?: string
  icon: IconName
  keys?: string
  /** Fills in the text, or runs the command. */
  accept(): void
}

const REALM = 'realm'

export function CommandBar() {
  const snapshot = useRealm((s) => s.snapshot)!
  const selectedUnitId = useRealm((s) => s.selectedUnitId)
  const selectedCityId = useRealm((s) => s.selectedCityId)
  const focusedLoopId = useRealm((s) => s.focused?.loop.id)
  const realmMode = useRealm((s) => s.realmMode)
  const whenBusy = useRealm((s) => s.whenBusy)
  const unit = useUnit(selectedUnitId)
  // Each addressee has a draft of its own, so half a sentence never reaches somebody else.
  const key = realmMode || !unit ? REALM : unit.id
  const text = useRealm((s) => s.drafts[key] ?? '')
  const images = useRealm((s) => s.attachments[key]) ?? []
  const features = useFeatures(unit).data

  const [caret, setCaret] = useState(0)
  const [active, setActive] = useState(0)
  const [dismissed, setDismissed] = useState(false)
  const [hasFocus, setHasFocus] = useState(false)
  const input = useRef<HTMLTextAreaElement>(null)

  const route = useMemo(() => routeText(text, { units: snapshot.units, selectedUnitId, realmMode }), [text, snapshot.units, selectedUnitId, realmMode])
  const addressee = snapshot.units.find((u) => u.id === route.unitId)
  const direct = route.to === 'unit' ? unit : undefined
  const busy = !!direct && ['working', 'waiting', 'starting'].includes(direct.status)

  const update = (value: string, at = value.length) => {
    setDraft(key, value)
    setCaret(at)
    setActive(0)
    setDismissed(false)
  }
  const setImages = (next: ImageInput[]) => useRealm.setState((s) => ({ attachments: { ...s.attachments, [key]: next } }))

  useEffect(() => { if (realmMode) input.current?.focus() }, [realmMode])
  useEffect(() => { setActive(0); setDismissed(false) }, [key])

  /* ---------------------------------------------- what the popup offers */

  const completion = direct ? completionAt(text, caret) : null
  const fileQuery = useDeferredValue(completion?.kind === 'file' ? completion.query : null)
  const files = useQuery('files', fileQuery !== null && direct ? { cityId: direct.cityId, unitId: direct.id, query: fileQuery } : null)

  const complete = (value: string) => {
    if (!completion) return
    const next = applyCompletion(text, completion, value)
    update(next.text, next.caret)
    requestAnimationFrame(() => input.current?.setSelectionRange(next.caret, next.caret))
  }

  const reading = useMemo(() => {
    if (direct || !text.trim()) return null
    return interpret(text, { snapshot, selectedUnitId, focusedLoopId })
  }, [direct, text, snapshot, selectedUnitId, focusedLoopId])

  const finish = () => {
    clear()
    useRealm.setState({ realmMode: false })
    input.current?.blur()
  }

  const clear = () => { update(''); if (images.length) setImages([]) }

  const suggestions: Suggestion[] = (() => {
    if (completion?.kind === 'command') {
      return rank(completion.query, features?.commands ?? [], (c) => c.name).slice(0, 60).map((c) => ({
        id: c.name, label: c.name, hint: [c.argumentHint, c.description].filter(Boolean).join('  '), icon: 'spark', accept: () => complete(c.name),
      }))
    }
    if (completion?.kind === 'file') return (files.data ?? []).slice(0, 40).map((f) => ({ id: f, label: f, icon: 'read', accept: () => complete(f) }))
    if (direct) return []
    const out: Suggestion[] = []
    if (reading && reading.type !== 'unclear') {
      out.push({ id: 'reading', label: reading.say, icon: reading.type === 'commands' ? 'send' : 'right', accept: () => { finish(); void perform(reading) } })
    }
    if (realmMode || text.trim()) {
      const entries = paletteEntries({ snapshot, selectedUnitId, selectedCityId, focusedLoopId, features })
      for (const e of rank(text, entries, (x) => `${x.label} ${x.hint ?? ''}`).slice(0, 80)) {
        const entry: Suggestion = { id: e.id, label: e.label, hint: e.hint, icon: e.icon, keys: e.keys, accept: () => { finish(); e.run() } }
        // Typing out an entry's own words means that entry, however else they could be read.
        if (out[0]?.id === 'reading' && namesEntry(text, e.label, addressee?.name)) out.unshift(entry)
        else out.push(entry)
      }
    }
    return out
  })()
  const showPopup = hasFocus && !dismissed && (suggestions.length > 0 || completion?.kind === 'file')
  const current = Math.min(active, suggestions.length - 1)

  /* ------------------------------------------------------------ sending */

  const submit = (other = false) => {
    const order = text.trim()
    if (!direct) {
      const chosen = suggestions[current]
      if (chosen) return chosen.accept()
      if (reading) return useRealm.setState({ answer: reading.say })
      return
    }
    if (!order && images.length === 0) return
    const mode = busy && other ? (whenBusy === 'steer' ? 'queue' : 'steer') : whenBusy
    const command = { type: 'unit.order' as const, unitId: direct.id, text: order, images: images.length ? images : undefined, via: 'text' as const, whenBusy: mode }
    const loop = useRealm.getState().focused?.loop
    clear()
    if (loop && settles(command, loop, standingRequest(loop, snapshot.units))) {
      input.current?.blur()
      return void answerLoop(loop, [command])
    }
    void dispatch(command).then((result) => {
      // Give the words back rather than losing them.
      if (!result.ok && !useRealm.getState().drafts[key]) { setDraft(key, order); setImages(images) }
    })
  }

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return
    if (showPopup && suggestions.length > 0) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault()
        return setActive((current + (e.key === 'ArrowDown' ? 1 : -1) + suggestions.length) % suggestions.length)
      }
      const picks = e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)
      if (completion && picks) {
        // A command typed out in full is an order, not something to complete again.
        if (e.key === 'Enter' && completion.kind === 'command' && suggestions[current]?.label === completion.query) return e.preventDefault(), submit()
        e.preventDefault()
        return suggestions[current]?.accept()
      }
      if (completion && e.key === 'Escape') {
        e.stopPropagation()
        return setDismissed(true)
      }
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      submit(e.metaKey || e.ctrlKey)
    }
  }

  const attach = async (list: File[]) => {
    try {
      const added = await Promise.all(list.map(readImage))
      setImages([...images, ...added].slice(0, 10))
    } catch (e) {
      toast('error', message(e))
    }
  }
  const onPaste = (e: ClipboardEvent) => {
    const found = imageFiles(e.clipboardData.files)
    if (!direct || found.length === 0) return
    e.preventDefault()
    void attach(found)
  }
  const onDrop = (e: DragEvent) => {
    e.preventDefault()
    if (direct) void attach(imageFiles(e.dataTransfer.files))
  }

  const target = direct?.name ?? (addressee ? addressee.name : 'Hexarch')
  const placeholder = direct ? (busy && whenBusy === 'queue' ? `Queue an order for ${direct.name}` : `Give ${direct.name} an order`) : 'Type a command, a question, or a unit’s name'
  return (
    <section className="command-bar frame" aria-label="Command bar" data-region onDragOver={(e) => e.preventDefault()} onDrop={onDrop}>
      {showPopup && (
        <div className="popup suggestions" role="listbox" id="suggestions" aria-label="Suggestions">
          {suggestions.map((s, i) => <SuggestionRow key={s.id} suggestion={s} selected={i === current} id={`suggestion-${i}`} />)}
          {suggestions.length === 0 && <p className="empty-note">{files.loading ? 'Looking for files' : (files.error ?? 'No file matches')}</p>}
        </div>
      )}
      {images.length > 0 && (
        <ul className="attached" aria-label="Attached images">
          {images.map((img, i) => (
            <li key={i}>
              <img src={imageUrl(img)} alt={img.name ?? `Image ${i + 1}`} />
              <button type="button" aria-label={`Remove ${img.name ?? 'image'}`} onClick={() => setImages(images.filter((_, j) => j !== i))}><Icon name="close" size={11} /></button>
            </li>
          ))}
        </ul>
      )}
      <div className="bar-row">
        <span className="addressee" title={addressee ? `This goes to ${target}` : 'This goes to the app, not to a unit'}>
          {addressee ? <Crest id={addressee.id} name={addressee.name} engine={addressee.engine} size={26} /> : <Icon name="spark" size={18} />}
          <span className="ellipsis">{target}</span>
        </span>
        <textarea
          ref={input} rows={1} value={text} placeholder={placeholder} aria-label={direct ? `Order for ${direct.name}` : 'Command'}
          role="combobox" aria-expanded={showPopup} aria-controls="suggestions" aria-autocomplete="list" aria-activedescendant={showPopup && current >= 0 ? `suggestion-${current}` : undefined}
          onChange={(e) => update(e.target.value, e.target.selectionStart)}
          onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
          onKeyDown={onKeyDown} onPaste={onPaste}
          onFocus={() => setHasFocus(true)}
          onBlur={() => { setHasFocus(false); if (realmMode) useRealm.setState({ realmMode: false }) }}
        />
        {busy && (
          <div className="when-busy" role="group" aria-label={`${direct.name} is busy`}>
            <button type="button" aria-pressed={whenBusy === 'steer'} title="Goes into what it is doing now. ⌘Enter does the other." onClick={() => useRealm.setState({ whenBusy: 'steer' })}>Steer now</button>
            <button type="button" aria-pressed={whenBusy === 'queue'} title="Waits until it has finished. ⌘Enter does the other." onClick={() => useRealm.setState({ whenBusy: 'queue' })}>Queue</button>
          </div>
        )}
        {text.trim() || images.length > 0 ? (
          <button type="button" className="icon-btn bar-send" aria-label="Send" title="Send (Enter)" onClick={() => submit()}><Icon name="send" /></button>
        ) : (
          <button
            type="button" className="icon-btn" aria-label="Hold to talk" title="Hold to talk, or hold Space"
            onPointerDown={(e) => { e.currentTarget.setPointerCapture(e.pointerId); services.voice?.press() }}
            onPointerUp={() => services.voice?.release()} onPointerCancel={() => services.voice?.cancel()}
          ><Icon name="mic" /></button>
        )}
      </div>
    </section>
  )
}

/** "Ada" alone could be anything; "Ada: open ter" can only be the entry. */
function namesEntry(text: string, label: string, unitName = ''): boolean {
  const typed = text.trim().toLowerCase()
  return typed.length > unitName.length + 3 && label.toLowerCase().startsWith(typed)
}

function SuggestionRow({ suggestion, selected, id }: { suggestion: Suggestion; selected: boolean; id: string }) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => { if (selected) ref.current?.scrollIntoView({ block: 'nearest' }) }, [selected])
  return (
    <div ref={ref} role="option" id={id} aria-selected={selected} className="popup-item" onMouseDown={(e) => { e.preventDefault(); suggestion.accept() }}>
      <Icon name={suggestion.icon} size={16} />
      <span className="suggestion-label ellipsis">{suggestion.label}</span>
      {suggestion.hint && <span className="suggestion-hint ellipsis">{suggestion.hint}</span>}
      {suggestion.keys && <span className="kbd">{suggestion.keys}</span>}
    </div>
  )
}
