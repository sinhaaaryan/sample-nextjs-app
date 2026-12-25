import { join } from 'node:path'
import { app, dialog, Notification, powerMonitor, session, shell } from 'electron'
import type { RealmEvent } from '@shared/commands'
import { Channel } from './channels'
import { seedDemo } from './demo'
import { createDemoEngines, createEngines } from './engines'
import { registerIpc } from './ipc'
import { createLog, describeError } from './log'
import { installMenu } from './menu'
import { blockingCount, Notifier } from './notifier'
import { guardDevServer, registerAppScheme, serveRenderer } from './protocol'
import { Realm } from './realm'
import { readShellEnv, type Env } from './shell-env'
import { Terminals } from './terminal/terminals'
import { lockDown, MainWindow } from './window'

const demo = process.argv.includes('--demo') || process.env.HEXARCH_DEMO === '1'
// Set before anything reads it. It also keys the single-instance lock, so the demo runs beside the real app.
if (demo) app.setPath('userData', `${app.getPath('userData')} Demo`)

const userData = app.getPath('userData')
const logFile = join(userData, 'hexarch.log')
const devUrl = app.isPackaged ? undefined : process.env.ELECTRON_RENDERER_URL
const log = createLog(logFile, !app.isPackaged)

process.on('uncaughtException', (error) => log(`Uncaught exception: ${describeError(error)}`))
process.on('unhandledRejection', (reason) => log(`Unhandled rejection: ${describeError(reason)}`))

registerAppScheme()

if (app.requestSingleInstanceLock()) start()
else app.quit()

function start(): void {
  let shellEnv: Promise<Env> | undefined
  const env = (): Promise<Env> => (shellEnv ??= readShellEnv({ log }))

  let realm: Realm | undefined
  let window: MainWindow | undefined
  let notifier: Notifier | undefined
  let stopping: Promise<void> | undefined
  let quitConfirmed = false
  let stopped = false

  const terminals = new Terminals({
    data: (terminalId, data) => window?.send(Channel.terminalData, terminalId, data),
    exit: (terminalId, exitCode) => window?.send(Channel.terminalExit, terminalId, exitCode),
  })

  const onRealmEvent = (event: RealmEvent): void => {
    window?.send(Channel.event, event)
    if (event.type === 'loop-opened') notifier?.loopOpened(event.loop)
    if (event.type !== 'snapshot') return
    notifier?.update(event.snapshot)
    updateBadge(blockingCount(event.snapshot))
  }

  // For the git commands the realm runs: hooks, credential helpers and git-lfs live on the user's PATH.
  void env().then(({ PATH }) => { if (PATH) process.env.PATH = PATH })

  const openRealm = async (): Promise<Realm> => {
    const sandboxDir = join(userData, 'projects')
    const engines = demo
      ? createDemoEngines(sandboxDir, Number(process.env.HEXARCH_SIM_PACE) || 1)
      : createEngines({ env, settings: () => realm?.settings, log })
    const opened = await Realm.open({ engines, dataDir: join(userData, 'realm'), demo, log })
    realm = opened
    notifier = new Notifier({
      snapshot: () => opened.snapshot(),
      windowFocused: () => window?.focused ?? false,
      show: ({ title, body, target }) => {
        const notification = new Notification({ title, body, silent: window?.focused ?? false })
        notification.on('click', () => window?.request(Channel.focus, target))
        notification.show()
        return () => notification.close()
      },
    })
    opened.onEvent(onRealmEvent)
    updateBadge(blockingCount(opened.snapshot()))
    if (demo) {
      await seedDemo({ dataDir: userData, sandboxDir, env: await env(), log, execute: (command) => opened.execute(command) })
    } else if (opened.settings.claudePath || opened.settings.codexPath) {
      // The first probe ran before these were loaded.
      void opened.execute({ type: 'engines.probe' })
    }
    return opened
  }

  const shutDown = (): Promise<void> => (stopping ??= (async () => {
    notifier?.dispose()
    const work = Promise.allSettled([terminals.dispose(), realm?.close()])
    const results = await Promise.race([work, new Promise<undefined>((resolve) => setTimeout(resolve, 8_000))])
    if (!results) log('Shutting down took too long, quitting anyway')
    for (const result of results ?? []) if (result.status === 'rejected') log(`Shutdown: ${describeError(result.reason)}`)
  })())

  const quitNow = (): void => {
    quitConfirmed = true
    void shutDown().then(() => {
      stopped = true
      app.quit()
      setTimeout(() => app.exit(0), 3_000)
    })
  }

  app.on('before-quit', (event) => {
    if (stopped) return
    event.preventDefault()
    if (stopping) return
    const busy = realm?.snapshot().units.filter((unit) => ['starting', 'working', 'waiting'].includes(unit.status)) ?? []
    if (quitConfirmed || busy.length === 0) return quitNow()
    void confirmQuit(busy.map((unit) => unit.name)).then((yes) => (yes ? quitNow() : window?.show()))
  })
  app.on('window-all-closed', () => {
    // On a Mac the agents keep working and the Dock icon brings the window back.
    if (process.platform !== 'darwin') app.quit()
  })
  app.on('activate', () => window?.show())
  app.on('second-instance', () => window?.show())
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, quitNow)

  void app.whenReady().then(async () => {
    // Asking would hold up the whole machine's shutdown.
    powerMonitor.on('shutdown', quitNow)
    lockDown(session.defaultSession, app, devUrl, log)
    if (devUrl) guardDevServer(session.defaultSession, devUrl)
    else serveRenderer(session.defaultSession, join(import.meta.dirname, '../renderer'), log)

    const main = new MainWindow({
      session: session.defaultSession,
      preload: join(import.meta.dirname, '../preload/index.cjs'),
      stateFile: join(userData, 'window.json'),
      devUrl,
      log,
      onPageGone: () => terminals.closeAll(),
    })
    window = main
    installMenu({
      dev: !app.isPackaged,
      onItem: (item) => main.request(Channel.menu, item),
      onRevealLog: () => shell.showItemInFolder(logFile),
    })
    const opening = openRealm()
    registerIpc({ window: main, realm: opening, terminals, env, devUrl, log })
    main.show()
    await opening
  }).catch((error: unknown) => {
    log(`Could not start: ${describeError(error)}`)
    dialog.showErrorBox('Hexarch could not start', `${error instanceof Error ? error.message : String(error)}\n\nDetails are in ${logFile}`)
    quitNow()
  })
}

function updateBadge(count: number): void {
  app.dock?.setBadge(count > 0 ? String(count) : '')
}

async function confirmQuit(names: string[]): Promise<boolean> {
  const { response } = await dialog.showMessageBox({
    type: 'question',
    message: names.length === 1 ? `${names[0]} is still working` : `${names.length} units are still working`,
    detail: 'Quitting stops them in the middle of their turn. Their sessions are kept and you can carry on later.',
    buttons: ['Quit', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
  })
  return response === 0
}
