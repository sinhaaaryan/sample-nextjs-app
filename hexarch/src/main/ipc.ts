import { access } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
import { dialog, ipcMain, shell, systemPreferences, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron'
import { z } from 'zod'
import type { RealmQueries } from '@shared/commands'
import { Channel, type Reply } from './channels'
import type { Realm } from './realm'
import type { Env } from './shell-env'
import type { TerminalCommand, Terminals } from './terminal/terminals'
import { externalUrl, isOwnUrl } from './urls'
import type { MainWindow } from './window'

export interface IpcDeps {
  window: MainWindow
  /** Pending while the realm is loading; the window opens before that. */
  realm: Promise<Realm>
  terminals: Terminals
  env(): Promise<Env>
  devUrl?: string
  log(message: string): void
}

const id = z.string().min(1).max(200)
const size = z.int().min(1).max(2000)

const queryArgs = {
  transcript: z.object({ unitId: id }),
  features: z.union([z.object({ unitId: id }), z.object({ engine: z.enum(['claude', 'codex', 'sim']), cityId: id })]),
  diff: z.object({ cityId: id, unitId: id.optional() }),
  pastSessions: z.object({ cityId: id }),
  files: z.object({ cityId: id, unitId: id.optional(), query: z.string().max(1000) }),
  ledger: z.object({}),
} satisfies { [Q in keyof RealmQueries]: z.ZodType<RealmQueries[Q]['args']> }

const queryName = z.enum(Object.keys(queryArgs) as [keyof RealmQueries, ...(keyof RealmQueries)[]])
const openTarget = z.object({ unitId: id, kind: z.enum(['engine', 'shell']), cols: size, rows: size })

/** The main-process half of HexarchApi. Everything that arrives here is checked before it is used. */
export function registerIpc({ window, realm, terminals, env, devUrl, log }: IpcDeps): void {
  const isOurs = (event: IpcMainEvent | IpcMainInvokeEvent): boolean => {
    const contents = window.current?.webContents
    const frame = event.senderFrame
    return contents !== undefined && frame !== null && event.sender === contents && frame === contents.mainFrame && isOwnUrl(frame.url, devUrl)
  }

  const handle = <T>(channel: string, run: (...args: unknown[]) => Promise<T> | T): void => {
    ipcMain.handle(channel, async (event, ...args): Promise<Reply<T>> => {
      if (!isOurs(event)) {
        log(`Refused ${channel} from ${event.senderFrame?.url ?? 'a frame that is gone'}`)
        return { ok: false, error: 'Not allowed.' }
      }
      try {
        return { ok: true, value: await run(...args) }
      } catch (error) {
        if (error instanceof z.ZodError) {
          log(`Invalid arguments for ${channel}: ${z.prettifyError(error)}`)
          return { ok: false, error: 'That request was not valid.' }
        }
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    })
  }

  const on = <A extends unknown[]>(channel: string, schema: z.ZodType<A>, run: (...args: A) => void): void => {
    ipcMain.on(channel, (event, ...args) => {
      const parsed = schema.safeParse(args)
      if (isOurs(event) && parsed.success) run(...parsed.data)
      else log(`Refused ${channel}`)
    })
  }

  handle(Channel.snapshot, async () => (await realm).snapshot())
  // The realm validates commands against the shared schema itself.
  handle(Channel.dispatch, async (command) => (await realm).execute(command))
  handle(Channel.query, async (name, args) => {
    const query = queryName.parse(name)
    return (await realm).query(query, queryArgs[query].parse(args ?? {}))
  })

  handle(Channel.pickDirectory, async () => {
    const options: Electron.OpenDialogOptions = { properties: ['openDirectory', 'createDirectory'], buttonLabel: 'Found City' }
    const parent = window.current
    const { canceled, filePaths } = await (parent ? dialog.showOpenDialog(parent, options) : dialog.showOpenDialog(options))
    return canceled ? null : (filePaths[0] ?? null)
  })
  handle(Channel.openExternal, async (input) => {
    const url = externalUrl(input)
    if (!url) throw new Error('Only web links can be opened.')
    await shell.openExternal(url)
  })
  handle(Channel.revealPath, async (input) => {
    const path = z.string().max(4096).parse(input)
    // Only ever shows it in Finder; nothing is opened or run.
    if (!isAbsolute(path) || !(await access(path).then(() => true, () => false))) throw new Error('That file no longer exists.')
    shell.showItemInFolder(resolve(path))
  })
  handle(Channel.requestMicrophone, () =>
    process.platform === 'darwin' ? systemPreferences.askForMediaAccess('microphone') : true)

  handle(Channel.terminalOpen, async (input) => {
    const target = openTarget.parse(input)
    const page = window.pageId
    const current = await realm
    const unit = current.snapshot().units.find((candidate) => candidate.id === target.unitId)
    if (!unit) throw new Error('That unit no longer exists.')
    const command = target.kind === 'engine' ? await current.terminalCommand(unit.id) : loginShell(unit.cwd, await env())
    const gone = (): void => { if (target.kind === 'engine') current.terminalClosed(unit.id) }
    try {
      if (!(await access(command.cwd).then(() => true, () => false))) throw new Error(`The directory is gone: ${command.cwd}`)
      // The page that asked may have been reloaded meanwhile, and nobody would ever close this terminal.
      if (window.pageId !== page) throw new Error('The window was reloaded.')
      return { terminalId: terminals.open(command, target.cols, target.rows, gone) }
    } catch (error) {
      gone()
      throw error
    }
  })
  on(Channel.terminalAttach, z.tuple([id]), (terminalId) => terminals.attach(terminalId))
  on(Channel.terminalWrite, z.tuple([id, z.string().max(4_000_000)]), (terminalId, data) => terminals.write(terminalId, data))
  on(Channel.terminalResize, z.tuple([id, size, size]), (terminalId, cols, rows) => terminals.resize(terminalId, cols, rows))
  on(Channel.terminalClose, z.tuple([id]), (terminalId) => terminals.close(terminalId))
}

function loginShell(cwd: string, env: Env): TerminalCommand {
  return { file: env.SHELL || (process.platform === 'darwin' ? '/bin/zsh' : '/bin/sh'), args: ['-l'], env, cwd }
}
