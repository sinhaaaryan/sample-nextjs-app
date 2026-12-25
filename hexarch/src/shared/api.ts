import type { CommandResult, RealmCommand, RealmEvent, RealmQueries, RealmQuery } from './commands'
import type { RealmSnapshot } from './types'

/** Exposed by the preload script as `window.hexarch`. The renderer has no other way out. */
export interface HexarchApi {
  platform: NodeJS.Platform
  snapshot(): Promise<RealmSnapshot>
  dispatch(command: RealmCommand): Promise<CommandResult>
  /** Rejects with a user-readable message. */
  query<Q extends RealmQuery>(name: Q, args: RealmQueries[Q]['args']): Promise<RealmQueries[Q]['result']>
  onEvent(listener: (event: RealmEvent) => void): () => void

  /** Native directory picker. Null when cancelled. */
  pickDirectory(): Promise<string | null>
  /** http(s) only. */
  openExternal(url: string): Promise<void>
  revealPath(path: string): Promise<void>
  /** macOS microphone permission; resolves to whether it is granted. */
  requestMicrophone(): Promise<boolean>
  /** Main asks the window to focus something, for example after a notification click. */
  onFocusRequest(listener: (target: { unitId?: string; loopId?: string }) => void): () => void
  /** App menu items that act on the window. */
  onMenu(listener: (item: MenuItem) => void): () => void

  terminal: {
    /** The engine's own terminal UI for a unit, or a plain login shell in its directory. */
    open(target: { unitId: string; kind: 'engine' | 'shell'; cols: number; rows: number }): Promise<{ terminalId: string }>
    write(terminalId: string, data: string): void
    resize(terminalId: string, cols: number, rows: number): void
    close(terminalId: string): void
    onData(listener: (terminalId: string, data: string) => void): () => void
    onExit(listener: (terminalId: string, exitCode: number) => void): () => void
  }
}

export type MenuItem = 'settings' | 'found-city' | 'new-unit' | 'next-loop' | 'end-turn' | 'overview' | 'ledger' | 'palette'

declare global {
  interface Window {
    hexarch: HexarchApi
  }
}
