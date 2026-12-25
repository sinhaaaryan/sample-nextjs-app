import { useEffect, useState, type ReactNode } from 'react'
import { services, useRealm } from '../store'
import { useVoice } from './ui/hooks'
import { Icon } from './ui/Icon'
import './voicestrip.css'

const BARS = [0.35, 0.6, 0.85, 1, 0.85, 0.6, 0.35]

/** What the app is hearing and about to do. */
export function VoiceStrip() {
  const voice = useVoice()
  const answer = useRealm((s) => s.answer)
  const readBackMs = useRealm((s) => s.snapshot?.settings.voice.readBackMs ?? 0)
  const { phase, intent } = voice

  if (phase === 'idle' || phase === 'unavailable') {
    if (voice.error) return <Strip><span className="voice-error" role="alert">{voice.error}</span></Strip>
    if (!answer) return null
    return (
      <Strip above>
        <p className="grow selectable" role="status">{answer}</p>
        <button type="button" className="icon-btn" aria-label="Dismiss" onClick={() => useRealm.setState({ answer: null })}><Icon name="close" size={14} /></button>
      </Strip>
    )
  }
  return (
    <Strip>
      {phase === 'listening' && (
        <>
          <span className="voice-level" aria-hidden="true">{BARS.map((b, i) => <i key={i} style={{ transform: `scaleY(${0.12 + Math.min(1, voice.level * 1.4) * b})` }} />)}</span>
          <span className="grow" role="status">Listening. Let go of Space when you are done.</span>
          <span className="card-link"><span className="kbd">Esc</span> Cancel</span>
        </>
      )}
      {phase === 'loading' && (
        <>
          <span className="spinner" />
          <span className="grow" role="status">Getting the speech model ready{voice.progress !== undefined && `, ${Math.round(voice.progress * 100)}%`}</span>
        </>
      )}
      {phase === 'transcribing' && <><span className="spinner" /><span role="status">{voice.heard ? `“${voice.heard}”` : 'Working out what you said'}</span></>}
      {phase === 'confirming' && (
        <>
          <div className="grow">
            {voice.heard && <p className="voice-heard">Heard “{voice.heard}”</p>}
            <p className="voice-say" role="status">{intent?.say}</p>
          </div>
          {intent && intent.type !== 'unclear' && intent.type !== 'answer' && <Countdown key={intent.say} ms={readBackMs} />}
          <button type="button" className="btn btn-primary" onClick={() => services.voice?.confirm()}>Send now</button>
          <button type="button" className="btn" onClick={() => services.voice?.cancel()}>Cancel <span className="kbd">Esc</span></button>
        </>
      )}
    </Strip>
  )
}

/** While voice is active it takes the place of the command bar, so it never covers a card. */
function Strip({ above, children }: { above?: boolean; children: ReactNode }) {
  return <div className="voice-strip" data-above={above}>{children}</div>
}

function Countdown({ ms }: { ms: number }) {
  const [left, setLeft] = useState(ms)
  useEffect(() => {
    const end = Date.now() + ms
    const timer = setInterval(() => setLeft(Math.max(0, end - Date.now())), 100)
    return () => clearInterval(timer)
  }, [ms])
  return (
    <span className="countdown num" title="Sends by itself when this runs out">
      <svg viewBox="0 0 36 36" width="34" height="34" aria-hidden="true">
        <circle cx="18" cy="18" r="15.500" fill="none" stroke="var(--ink-600)" strokeWidth="2.500" />
        <circle cx="18" cy="18" r="15.500" fill="none" stroke="var(--work)" strokeWidth="2.500" pathLength="1" strokeDasharray="1" strokeDashoffset={1 - (ms ? left / ms : 0)} transform="rotate(-90 18 18)" />
      </svg>
      <span>{Math.ceil(left / 1000)}</span>
    </span>
  )
}
