import { contextBridge, ipcRenderer } from 'electron'
import type { HexarchApi } from '@shared/api'
import { Channel, type Reply } from '../main/channels'

async function call<T>(channel: string, ...args: unknown[]): Promise<T> {
  // Electron prefixes the message of a rejected handler, so failures travel as values.
  const reply = (await ipcRenderer.invoke(channel, ...args)) as Reply<T>
  if (reply.ok) return reply.value
  throw new Error(reply.error)
}

/**
 * Fans a channel out to listeners. With `keep`, messages that arrive before the first listener wait for
 * it: a notification click can open the window long before React has mounted.
 */
function stream<A extends unknown[]>(channel: string, keep = false): (listener: (...args: A) => void) => () => void {
  const listeners = new Set<(...args: A) => void>()
  let early: A[] = []
  ipcRenderer.on(channel, (_event, ...args) => {
    if (keep && listeners.size === 0) early.push(args as A)
    for (const listener of [...listeners]) listener(...(args as A))
  })
  return (listener) => {
    // A fresh function each time, so that adding the same listener twice and removing it once works.
    const own = (...args: A): void => listener(...args)
    listeners.add(own)
    const waiting = early
    early = []
    if (waiting.length > 0) queueMicrotask(() => { for (const args of waiting) own(...args) })
    return () => void listeners.delete(own)
  }
}

const api: HexarchApi = {
  platform: process.platform,
  snapshot: () => call(Channel.snapshot),
  dispatch: (command) => call(Channel.dispatch, command),
  query: (name, args) => call(Channel.query, name, args),
  onEvent: stream(Channel.event),
  pickDirectory: () => call(Channel.pickDirectory),
  openExternal: (url) => call(Channel.openExternal, url),
  revealPath: (path) => call(Channel.revealPath, path),
  requestMicrophone: () => call(Channel.requestMicrophone),
  onFocusRequest: stream(Channel.focus, true),
  onMenu: stream(Channel.menu, true),
  terminal: {
    async open(target) {
      const opened = await call<{ terminalId: string }>(Channel.terminalOpen, target)
      // After the caller's continuation has run, so that it knows the id when output arrives.
      setTimeout(() => ipcRenderer.send(Channel.terminalAttach, opened.terminalId), 0)
      return opened
    },
    write: (terminalId, data) => ipcRenderer.send(Channel.terminalWrite, terminalId, data),
    resize: (terminalId, cols, rows) => ipcRenderer.send(Channel.terminalResize, terminalId, cols, rows),
    close: (terminalId) => ipcRenderer.send(Channel.terminalClose, terminalId),
    onData: stream(Channel.terminalData),
    onExit: stream(Channel.terminalExit),
  },
}

contextBridge.exposeInMainWorld('hexarch', api)
