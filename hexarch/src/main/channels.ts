/** IPC channel names, shared with the preload script. Keep this file free of imports. */
export const Channel = {
  snapshot: 'realm:snapshot',
  dispatch: 'realm:dispatch',
  query: 'realm:query',
  event: 'realm:event',
  pickDirectory: 'shell:pick-directory',
  openExternal: 'shell:open-external',
  revealPath: 'shell:reveal-path',
  requestMicrophone: 'shell:request-microphone',
  focus: 'shell:focus',
  menu: 'shell:menu',
  terminalOpen: 'terminal:open',
  terminalAttach: 'terminal:attach',
  terminalWrite: 'terminal:write',
  terminalResize: 'terminal:resize',
  terminalClose: 'terminal:close',
  terminalData: 'terminal:data',
  terminalExit: 'terminal:exit',
} as const

export type Reply<T> = { ok: true; value: T } | { ok: false; error: string }
