import { FitAddon } from '@xterm/addon-fit'
import { Terminal } from '@xterm/xterm'
import '@xterm/xterm/css/xterm.css'
import { useEffect, useRef, useState } from 'react'
import { closePanel, message, openPanel } from '../../store'
import { ENGINE_NAME, plural } from '../lib/format'
import { useUnit } from '../ui/hooks'
import { Screen } from '../ui/Screen'

export default function TerminalPanel({ unitId, mode }: { unitId: string; mode: 'engine' | 'shell' }) {
  const unit = useUnit(unitId)
  const host = useRef<HTMLDivElement>(null)
  const [status, setStatus] = useState<string>()

  useEffect(() => {
    const api = window.hexarch.terminal
    const css = getComputedStyle(document.documentElement)
    const color = (token: string) => css.getPropertyValue(token).trim()
    const term = new Terminal({
      fontFamily: color('--font-mono'), fontSize: 13, lineHeight: 1.2, cursorBlink: true, scrollback: 10_000, macOptionIsMeta: true,
      theme: { background: color('--ink-950'), foreground: color('--ivory'), cursor: color('--brass-200'), selectionBackground: '#31495d' },
      // Links printed by programs open in the browser, like links anywhere else.
      linkHandler: { activate: (_, url) => { if (/^https?:/i.test(url)) void window.hexarch.openExternal(url) } },
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(host.current!)
    fit.fit()
    term.focus()

    let id: string | undefined
    let closed = false
    // Output can arrive before open() has told us which terminal is ours.
    const early: [string, string][] = []
    const offData = api.onData((terminalId, data) => {
      if (id === undefined) early.push([terminalId, data])
      else if (terminalId === id) term.write(data)
    })
    const offExit = api.onExit((terminalId, code) => {
      if (terminalId === id) setStatus(code === 0 ? 'It has ended.' : `It ended with code ${code}.`)
    })
    api.open({ unitId, kind: mode, cols: term.cols, rows: term.rows }).then(
      (opened) => {
        if (closed) return api.close(opened.terminalId)
        id = opened.terminalId
        for (const [terminalId, data] of early) if (terminalId === id) term.write(data)
        api.resize(id, term.cols, term.rows)
      },
      (e: unknown) => setStatus(message(e)),
    )
    const input = term.onData((data) => { if (id) api.write(id, data) })
    const resize = term.onResize(({ cols, rows }) => { if (id) api.resize(id, cols, rows) })
    const observer = new ResizeObserver(() => fit.fit())
    observer.observe(host.current!)
    return () => {
      closed = true
      observer.disconnect()
      input.dispose()
      resize.dispose()
      offData()
      offExit()
      if (id) api.close(id)
      term.dispose()
    }
  }, [unitId, mode])

  if (!unit) return null
  return (
    <Screen
      title={unit.name} size="full" subtitle={<span className="mono">{unit.cwd}</span>}
      tools={
        <>
          {unit.inTerminal && unit.queue.length > 0 && <span className="dim nowrap">{plural(unit.queue.length, 'order')} waiting until this is closed</span>}
          <button type="button" className="btn" title="Close (⇧Esc)" onClick={closePanel}>Close the terminal <span className="kbd">⇧Esc</span></button>
          <div className="segments" role="group" aria-label="Terminal">
            <button type="button" aria-pressed={mode === 'engine'} onClick={() => openPanel({ kind: 'terminal', unitId, mode: 'engine' })}>{ENGINE_NAME[unit.engine]}</button>
            <button type="button" aria-pressed={mode === 'shell'} onClick={() => openPanel({ kind: 'terminal', unitId, mode: 'shell' })}>Shell</button>
          </div>
        </>
      }
    >
      {status && <p className="error-note" role="status">{status}</p>}
      <div className="terminal" ref={host} />
    </Screen>
  )
}
