import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { plural } from '../lib/format'
import { textParts } from '../lib/reveal'

/** Text the user decides on, with everything in it visible. */
export function AgentText({ text, foldGaps = false }: { text: string; foldGaps?: boolean }) {
  const parts = useMemo(() => textParts(text, foldGaps), [text, foldGaps])
  return parts.map((part, i) =>
    part.kind === 'plain' ? part.text : <span key={i} className="mark" title={part.kind === 'gap' ? 'Blank lines' : 'Characters that do not show'}>{part.text}</span>,
  )
}

/** Code of any length. What does not fit is counted rather than left to a scrollbar. */
export function AgentCode({ text }: { text: string }) {
  const ref = useRef<HTMLElement>(null)
  const [hidden, setHidden] = useState(0)
  const [all, setAll] = useState(false)
  useLayoutEffect(() => {
    if (all) return
    const code = ref.current!
    const measure = () => {
      const over = code.scrollHeight - code.clientHeight
      setHidden(over > 1 ? Math.ceil(over / parseFloat(getComputedStyle(code).lineHeight) - 0.1) : 0)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(code)
    return () => observer.disconnect()
  }, [text, all])
  return (
    <div className="agent-code">
      <code ref={ref} data-all={all || undefined}><AgentText text={text} foldGaps /></code>
      {hidden > 0 && <button type="button" className="link" aria-expanded={all} onClick={() => setAll(!all)}>{all ? 'Show less' : `Show ${plural(hidden, 'more line')}`}</button>}
    </div>
  )
}
