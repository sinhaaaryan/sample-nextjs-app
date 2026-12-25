import type { DeepPartial } from '@shared/util'
import type { EngineStatus, Settings } from '@shared/types'
import { useEffect, useState, type ReactNode } from 'react'
import { dispatch, services, useRealm } from '../../store'
import { CommandLine } from '../card/bodies'
import { STANCE_LABEL, STANCES } from '../lib/format'
import { engineProblem, engineUsable } from '../TopBar'
import { EngineMark } from '../ui/Crest'
import { Icon } from '../ui/Icon'
import { Screen } from '../ui/Screen'

const update = (patch: DeepPartial<Settings>) => void dispatch({ type: 'settings.update', patch })

export function EngineCard({ engine }: { engine: EngineStatus }) {
  const ok = engineUsable(engine)
  return (
    <div className="engine-card" data-ok={ok}>
      <EngineMark engine={engine.id} size={24} />
      <div className="grow stack-tight">
        <p><b>{engine.name}</b> <span className={ok ? 'dim' : 'stats-del'}>{ok ? (engine.version ?? 'Ready') : engineProblem(engine)}</span></p>
        {engine.path && <p className="mono faint ellipsis" title={engine.path}>{engine.path}</p>}
        {ok && engine.signedIn === 'unknown' && <p className="faint">Sign-in is only checked when it first runs.</p>}
        {engine.problem && <p className="selectable">{engine.problem}</p>}
        {!ok && engine.fix && <><p className="dim">Run this in a terminal, then check again:</p><CommandLine text={engine.fix} /></>}
      </div>
    </div>
  )
}

export function SettingsPanel() {
  const { settings, engines, demo } = useRealm((s) => s.snapshot)!
  const [checking, setChecking] = useState(false)
  const { voice } = settings
  const real = engines.filter((e) => demo || e.id !== 'sim')
  const check = async () => {
    setChecking(true)
    await dispatch({ type: 'engines.probe' })
    setChecking(false)
  }
  return (
    <Screen title="Settings" size="medium">
      <div className="settings">
        <section>
          <h3 className="section-title caps row">Engines <button type="button" className="btn small" disabled={checking} onClick={() => void check()}>{checking ? <span className="spinner" /> : <Icon name="refresh" size={13} />} Check again</button></h3>
          {real.map((e) => <EngineCard key={e.id} engine={e} />)}
          <Row label="Default for new units">
            <select className="select" value={settings.defaultEngine} onChange={(e) => update({ defaultEngine: e.target.value as Settings['defaultEngine'] })}>{real.map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}</select>
          </Row>
          <Row label="Default stance" help="How much new units may do without asking">
            <select className="select" value={settings.defaultStance} onChange={(e) => update({ defaultStance: e.target.value as Settings['defaultStance'] })}>{STANCES.map((s) => <option key={s} value={s}>{STANCE_LABEL[s]}</option>)}</select>
          </Row>
          <Row label="Claude Code path" help="Only if it is not found by itself"><TextSetting value={settings.claudePath ?? ''} placeholder="Found automatically" onSave={(claudePath) => update({ claudePath })} /></Row>
          <Row label="Codex path" help="Only if it is not found by itself"><TextSetting value={settings.codexPath ?? ''} placeholder="Found automatically" onSave={(codexPath) => update({ codexPath })} /></Row>
        </section>
        <section>
          <h3 className="section-title caps">Attention</h3>
          <Row label="Call a unit quiet after" help="Minutes without a sign of life while working"><NumberSetting value={settings.stallMinutes} min={1} max={240} onSave={(stallMinutes) => update({ stallMinutes })} /></Row>
          <Switch label="Notify me when a unit needs me" help="While Hexarch is in the background" checked={settings.notifications} onChange={(notifications) => update({ notifications })} />
        </section>
        <section>
          <h3 className="section-title caps">Voice</h3>
          <Switch label="Read each loop aloud when it comes up" checked={voice.speakLoops} onChange={(speakLoops) => update({ voice: { speakLoops } })} />
          <Row label="Voice">
            <span className="row"><VoiceSelect value={voice.voiceName} /><button type="button" className="btn small" onClick={() => services.voice?.speak('Ada needs approval.')}>Try it</button></span>
          </Row>
          <Row label="Speaking speed">
            <span className="row"><input type="range" className="grow" min={0.5} max={2} step={0.1} value={voice.rate} aria-valuetext={`${voice.rate} times`} onChange={(e) => update({ voice: { rate: Number(e.target.value) } })} /><span className="num">{voice.rate.toFixed(1)}×</span></span>
          </Row>
          <Row label="Time to cancel a spoken order" help="Seconds before it is sent"><NumberSetting value={voice.readBackMs / 1000} min={0} max={15} step={0.5} onSave={(s) => update({ voice: { readBackMs: Math.round(s * 1000) } })} /></Row>
          <Row label="Speech model" help="Runs on this Mac. A transformers.js model id."><TextSetting value={voice.model} placeholder="Model id" required onSave={(model) => update({ voice: { model } })} /></Row>
          <Row label="Microphone"><button type="button" className="btn small" onClick={() => void window.hexarch.requestMicrophone().then((ok) => useRealm.setState({ answer: ok ? 'The microphone is ready. Hold Space to talk.' : 'macOS has blocked the microphone. Allow it in System Settings, Privacy and Security, Microphone.' }))}>Check permission</button></Row>
        </section>
      </div>
    </Screen>
  )
}

function Row({ label, help, children }: { label: string; help?: string; children: ReactNode }) {
  return <label className="setting"><span>{label}{help && <span className="help block">{help}</span>}</span><span className="setting-control">{children}</span></label>
}

function Switch({ label, help, checked, onChange }: { label: string; help?: string; checked: boolean; onChange(v: boolean): void }) {
  return <label className="check"><input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} /><span>{label}{help && <span className="help block">{help}</span>}</span></label>
}

/** Saves when left or on Enter, not on every key. */
function TextSetting({ value, placeholder, required, onSave }: { value: string; placeholder: string; required?: boolean; onSave(v: string): void }) {
  const [text, setText] = useState(value)
  useEffect(() => setText(value), [value])
  const save = () => {
    const next = text.trim()
    if (required && !next) setText(value)
    else if (next !== value) onSave(next)
  }
  return <input className="input mono" value={text} placeholder={placeholder} spellCheck={false} onChange={(e) => setText(e.target.value)} onBlur={save} onKeyDown={(e) => e.key === 'Enter' && save()} />
}

function NumberSetting({ value, min, max, step = 1, onSave }: { value: number; min: number; max: number; step?: number; onSave(v: number): void }) {
  const [text, setText] = useState(String(value))
  useEffect(() => setText(String(value)), [value])
  const save = () => {
    const next = Number(text)
    if (text === '' || !Number.isFinite(next)) return setText(String(value))
    const inRange = Math.min(max, Math.max(min, next))
    setText(String(inRange))
    if (inRange !== value) onSave(inRange)
  }
  return <input className="input num" type="number" min={min} max={max} step={step} value={text} onChange={(e) => setText(e.target.value)} onBlur={save} onKeyDown={(e) => e.key === 'Enter' && save()} />
}

function VoiceSelect({ value }: { value?: string }) {
  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>([])
  useEffect(() => {
    const load = () => setVoices(speechSynthesis.getVoices())
    load()
    speechSynthesis.addEventListener('voiceschanged', load)
    return () => speechSynthesis.removeEventListener('voiceschanged', load)
  }, [])
  const known = voices.some((v) => v.name === value)
  return (
    <select className="select" aria-label="Voice" value={value ?? ''} onChange={(e) => update({ voice: { voiceName: e.target.value } })}>
      <option value="">System default</option>
      {value && !known && <option value={value}>{value}</option>}
      {voices.map((v) => <option key={v.voiceURI} value={v.name}>{v.name} ({v.lang})</option>)}
    </select>
  )
}
