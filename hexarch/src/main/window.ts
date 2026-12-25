import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { BrowserWindow, screen, type Rectangle, type Session } from 'electron'
import { z } from 'zod'
import { APP_ORIGIN, isOwnUrl } from './urls'

export interface WindowOptions {
  session: Session
  preload: string
  stateFile: string
  devUrl?: string
  log(message: string): void
  /** The page is gone or about to be replaced; anything tied to it should be cleaned up. */
  onPageGone(): void
}

const boundsSchema = z.object({
  x: z.int(), y: z.int(), width: z.int().min(200), height: z.int().min(200), maximized: z.boolean(), fullscreen: z.boolean(),
})

/** The one window. It can be closed and reopened while the app and its agents keep running. */
export class MainWindow {
  readonly #options: WindowOptions
  #window: BrowserWindow | undefined
  #loaded = false
  #waiting: [channel: string, ...args: unknown[]][] = []
  #lastCrash = 0
  #pageId = 0

  constructor(options: WindowOptions) {
    this.#options = options
  }

  get current(): BrowserWindow | undefined {
    return this.#window
  }

  /** Changes whenever the page is replaced. */
  get pageId(): number {
    return this.#pageId
  }

  get focused(): boolean {
    return this.#window?.isFocused() ?? false
  }

  show(): void {
    const window = this.#window
    if (!window) return this.#create()
    if (window.isMinimized()) window.restore()
    // Before the first paint, ready-to-show takes care of it.
    if (this.#loaded) window.show()
    window.focus()
  }

  /** For state updates: a page that is not there yet asks for a snapshot when it is. */
  send(channel: string, ...args: unknown[]): void {
    if (this.#loaded && this.#window) this.#window.webContents.send(channel, ...args)
  }

  /** For one-off requests to the page: opens the window if needed and waits for it to load. */
  request(channel: string, ...args: unknown[]): void {
    this.show()
    if (this.#loaded) this.send(channel, ...args)
    else this.#waiting.push([channel, ...args])
  }

  #create(): void {
    const { session, preload, devUrl, log } = this.#options
    const state = this.#restoreState()
    const window = new BrowserWindow({
      ...(state ? { x: state.x, y: state.y, width: state.width, height: state.height } : { width: 1440, height: 900 }),
      minWidth: 900,
      minHeight: 600,
      show: false,
      title: 'Hexarch',
      titleBarStyle: 'hiddenInset',
      backgroundColor: '#0b1016',
      fullscreen: state?.fullscreen ?? false,
      webPreferences: {
        session,
        preload,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        webviewTag: false,
        spellcheck: false,
        // Voice read-back speaks when a loop opens, without a click before it.
        autoplayPolicy: 'no-user-gesture-required',
      },
    })
    this.#window = window
    this.#loaded = false
    if (state?.maximized) window.maximize()

    const { webContents } = window
    window.once('ready-to-show', () => window.show())
    window.on('close', () => this.#saveState(window))
    window.on('closed', () => {
      this.#window = undefined
      this.#pageGone()
    })
    // On commit, not on start: a navigation that gets blocked leaves the page as it is.
    webContents.on('did-navigate', () => this.#pageGone())
    webContents.on('dom-ready', () => {
      this.#loaded = true
      for (const [channel, ...args] of this.#waiting.splice(0)) this.send(channel, ...args)
    })
    webContents.on('did-fail-load', (_event, code, description, url) => log(`Could not load ${url}: ${description} (${code})`))
    webContents.on('preload-error', (_event, _path, error) => log(`Preload failed: ${error.stack ?? error.message}`))
    webContents.on('render-process-gone', (_event, details) => {
      if (details.reason === 'clean-exit') return
      log(`The window's process is gone: ${details.reason} (${details.exitCode})`)
      this.#pageGone()
      // Once is bad luck, twice in a row would be a loop.
      if (Date.now() - this.#lastCrash > 30_000) webContents.reload()
      this.#lastCrash = Date.now()
    })

    window.loadURL(devUrl ?? `${APP_ORIGIN}/index.html`).catch(() => {
      // Reported through did-fail-load. Show the window anyway, an invisible app is worse.
      if (!window.isDestroyed()) window.show()
    })
  }

  #pageGone(): void {
    this.#loaded = false
    this.#pageId++
    this.#options.onPageGone()
  }

  #restoreState(): z.output<typeof boundsSchema> | undefined {
    try {
      const state = boundsSchema.parse(JSON.parse(readFileSync(this.#options.stateFile, 'utf8')))
      return isReachable(state, screen.getAllDisplays().map((display) => display.workArea)) ? state : undefined
    } catch {
      return undefined
    }
  }

  #saveState(window: BrowserWindow): void {
    const state = { ...window.getNormalBounds(), maximized: window.isMaximized(), fullscreen: window.isFullScreen() }
    try {
      mkdirSync(dirname(this.#options.stateFile), { recursive: true })
      writeFileSync(this.#options.stateFile, JSON.stringify(state))
    } catch (error) {
      this.#options.log(`Could not save the window position: ${String(error)}`)
    }
  }
}

/** Whether enough of the title bar is on some display to grab it; monitors get unplugged. */
export function isReachable(window: Rectangle, areas: Rectangle[]): boolean {
  return areas.some((area) => {
    const overlap = Math.min(window.x + window.width, area.x + area.width) - Math.max(window.x, area.x)
    return overlap >= 120 && window.y >= area.y - 10 && window.y <= area.y + area.height - 60
  })
}

/** Applies to every web contents the app will ever have, not only the main window's. */
export function lockDown(session: Session, contents: Electron.App, devUrl: string | undefined, log: (message: string) => void): void {
  contents.on('web-contents-created', (_event, webContents) => {
    webContents.on('will-attach-webview', (event) => event.preventDefault())
    webContents.on('will-frame-navigate', (event) => {
      if (event.isMainFrame && isOwnUrl(event.url, devUrl)) return
      log(`Blocked navigation to ${event.url}`)
      event.preventDefault()
    })
    webContents.on('will-redirect', (event) => {
      if (!isOwnUrl(event.url, devUrl)) event.preventDefault()
    })
    webContents.setWindowOpenHandler(({ url }) => {
      log(`Blocked a new window for ${url}`)
      return { action: 'deny' }
    })
  })

  // Push-to-talk and the copy buttons. Reading the clipboard, the camera and everything else stay denied.
  session.setPermissionRequestHandler((_webContents, permission, done, details) => {
    const types = 'mediaTypes' in details ? details.mediaTypes : undefined
    const wanted = permission === 'clipboard-sanitized-write' || (permission === 'media' && types?.length === 1 && types[0] === 'audio')
    done(wanted && details.isMainFrame && isOwnUrl(details.requestingUrl, devUrl))
  })
  session.setPermissionCheckHandler((_webContents, permission, origin, details) => {
    const wanted = permission === 'clipboard-sanitized-write' || (permission === 'media' && details.mediaType === 'audio')
    return wanted && details.isMainFrame && isOwnUrl(origin, devUrl)
  })
  session.setDevicePermissionHandler(() => false)
}
