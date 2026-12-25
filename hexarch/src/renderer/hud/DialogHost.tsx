import { useEffect, useRef, useState, type FormEvent } from 'react'
import { ensureTranscript, useRealm, type Dialog, type DialogField } from '../store'
import { age } from './lib/format'
import { AgentText } from './ui/AgentText'
import { usePressGuard } from './ui/hooks'
import './dialog.css'
import { excerpt } from '@shared/util'

const close = () => useRealm.setState({ dialog: null })

/** What is typed stays in this component, so a secret is gone as soon as the dialog closes. */
export function DialogHost({ dialog }: { dialog: Dialog }) {
  const ref = useRef<HTMLFormElement>(null)
  const [values, setValues] = useState<Record<string, string | boolean>>(() =>
    Object.fromEntries((dialog.fields ?? []).map((f) => [f.name, f.initial ?? (f.type === 'boolean' ? false : f.type === 'select' && f.required ? (f.options?.[0]?.value ?? '') : '')])),
  )
  const { armed, guard } = usePressGuard()
  const missing = dialog.fields?.some((f) => f.required && f.type !== 'boolean' && !String(values[f.name] ?? '').trim())

  useEffect(() => {
    const before = document.activeElement
    const form = ref.current!
    const first = form.querySelector<HTMLElement>(dialog.danger ? '[data-cancel]' : 'input, textarea, select') ?? form.querySelector<HTMLElement>('button[type=submit]')
    // A long text starts at its beginning, not where the buttons are.
    first?.focus({ preventScroll: true })
    if (first instanceof HTMLInputElement) first.select()
    return () => { if (before instanceof HTMLElement && before.isConnected) before.focus() }
  }, [])

  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (missing) return
    close()
    dialog.onConfirm(values)
  }

  return (
    <div className="dialog-backdrop" onPointerDown={(e) => e.target === e.currentTarget && armed() && close()}>
      <form className="dialog frame" role={dialog.fields ? 'dialog' : 'alertdialog'} aria-modal="true" aria-labelledby="dialog-title" aria-describedby="dialog-body" ref={ref} onSubmit={submit} {...guard}>
        <h2 id="dialog-title">{dialog.title}</h2>
        {dialog.body && <div id="dialog-body" className="dialog-text">{typeof dialog.body === 'string' ? <AgentText text={dialog.body} foldGaps /> : dialog.body}</div>}
        {dialog.fields?.map((f) => (
          <Field key={f.name} field={f} unitId={dialog.unitId} value={values[f.name] ?? ''} onChange={(v) => setValues({ ...values, [f.name]: v })} onSubmit={() => ref.current?.requestSubmit()} />
        ))}
        <footer>
          <button type="button" className="btn" data-cancel onClick={close}>Cancel</button>
          <button type="submit" className={`btn ${dialog.danger ? 'btn-danger' : 'btn-primary'}`} disabled={missing}>{dialog.confirm}</button>
        </footer>
      </form>
    </div>
  )
}

interface FieldProps {
  field: DialogField
  unitId?: string
  value: string | boolean
  onChange(value: string | boolean): void
  onSubmit(): void
}

function Field({ field, unitId, value, onChange, onSubmit }: FieldProps) {
  if (field.type === 'boolean') {
    return (
      <label className="check">
        <input type="checkbox" checked={value === true} onChange={(e) => onChange(e.target.checked)} />
        <span>{field.label}{field.help && <span className="help"><br />{field.help}</span>}</span>
      </label>
    )
  }
  const text = String(value)
  return (
    <label className="field">
      <span className="label">{field.label}{!field.required && <span className="faint"> (optional)</span>}</span>
      {field.type === 'select' && (
        <select className="select" value={text} onChange={(e) => onChange(e.target.value)}>
          {!field.required && <option value="">None</option>}
          {field.options?.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
        </select>
      )}
      {field.type === 'secret' && <input className="input" type="password" autoComplete="off" spellCheck={false} value={text} placeholder={field.placeholder} onChange={(e) => onChange(e.target.value)} />}
      {field.type === 'text' && <input className="input" value={text} placeholder={field.placeholder} onChange={(e) => onChange(e.target.value)} />}
      {field.type === 'longtext' && (
        <textarea
          className="input" rows={5} value={text} placeholder={field.placeholder} onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); onSubmit() } }}
        />
      )}
      {field.type === 'checkpoint' && unitId && <Checkpoints unitId={unitId} value={text} onChange={onChange} />}
      {field.help && <span className="help">{field.help}</span>}
    </label>
  )
}

/** The unit's earlier orders, newest first. */
function Checkpoints({ unitId, value, onChange }: { unitId: string; value: string; onChange(value: string): void }) {
  const items = useRealm((s) => s.transcripts[unitId]?.items)
  const error = useRealm((s) => s.transcriptErrors[unitId])
  useEffect(() => ensureTranscript(unitId), [unitId])
  if (error) return <span className="error-note">{error}</span>
  if (!items) return <span className="faint">Loading its orders</span>
  const orders = items.filter((i) => i.type === 'user' && !i.escortId).toReversed()
  if (orders.length === 0) return <span className="faint">It has had no orders yet.</span>
  return (
    <select className="select" size={Math.min(8, Math.max(3, orders.length))} value={value} onChange={(e) => onChange(e.target.value)} style={{ background: 'var(--ink-900)', height: 'auto' }}>
      {orders.map((o) => <option key={o.id} value={o.id}>{o.type === 'user' && excerpt(o.text, 70)} ({age(o.at, Date.now())})</option>)}
    </select>
  )
}
