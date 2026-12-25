import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { _electron, type ElectronApplication, type Page } from 'playwright-core'
import type { CommandData, RealmCommand } from '@shared/commands'
import type { HexarchApi } from '@shared/api'
import type { Loop, RealmSnapshot } from '@shared/types'

const electronPath = createRequire(import.meta.url)('electron') as unknown as string

/** The built app, driven through window.hexarch, the same way the HUD does it. */
export class App {
  readonly electron: ElectronApplication
  readonly page: Page
  readonly #output: string[]

  private constructor(electron: ElectronApplication, page: Page, output: string[]) {
    this.electron = electron
    this.page = page
    this.#output = output
  }

  static async start(dataDir: string, { demo = true } = {}): Promise<App> {
    const electron = await _electron.launch({
      executablePath: electronPath,
      args: [
        // Chromium's sandbox refuses to start as root, which is what CI containers run as.
        ...(process.platform === 'linux' && process.getuid?.() === 0 ? ['--no-sandbox'] : []),
        `--user-data-dir=${dataDir}`,
        process.env.HEXARCH_E2E_APP ?? resolve(import.meta.dirname, '..'),
        ...(demo ? ['--demo'] : []),
      ],
      env: { ...process.env, HEXARCH_SIM_PACE: '50' } as Record<string, string>,
    })
    const output: string[] = []
    for (const stream of [electron.process().stdout, electron.process().stderr]) stream?.on('data', (chunk: Buffer) => output.push(String(chunk)))
    // Closing the app with units at work asks first, and nobody is there to answer.
    await electron.evaluate(({ dialog }) => {
      dialog.showMessageBox = (async () => ({ response: 0, checkboxChecked: false })) as typeof dialog.showMessageBox
    })
    const page = await electron.firstWindow()
    await page.waitForFunction(() => 'hexarch' in window)
    return new App(electron, page, output)
  }

  /** Calls the bridge. The function runs in the page, so it can only use its argument. */
  api<T, A = undefined>(run: (api: HexarchApi, arg: A) => Promise<T> | T, arg?: A): Promise<T> {
    return this.page.evaluate(`(${run.toString()})(window.hexarch, ${JSON.stringify(arg) ?? 'undefined'})`) as Promise<T>
  }

  snapshot(): Promise<RealmSnapshot> {
    return this.api((api) => api.snapshot())
  }

  async dispatch(command: RealmCommand): Promise<CommandData> {
    const result = await this.api((api, c: RealmCommand) => api.dispatch(c), command)
    if (!result.ok) throw new Error(`${command.type}: ${result.error}`)
    return result.data
  }

  /** Polls the realm until `find` returns something. */
  async until<T>(what: string, find: (snapshot: RealmSnapshot) => T | undefined | false | null, timeoutMs = 20_000): Promise<T> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const snapshot = await this.snapshot()
      const found = find(snapshot)
      if (found) return found
      if (Date.now() > deadline) {
        const { units, loops } = snapshot
        throw new Error(`Timed out waiting for ${what}\n${JSON.stringify({ units, loops }, null, 1).slice(0, 4000)}\n${this.#output.join('').slice(-3000)}`)
      }
      await new Promise((r) => setTimeout(r, 50))
    }
  }

  loopOf(unitId: string, kind: Loop['kind']): Promise<Loop> {
    return this.until(`a ${kind} loop`, ({ loops }) => loops.find((loop) => loop.unitId === unitId && loop.kind === kind && loop.state === 'open'))
  }

  /** Quits the way a user does and waits for the process to be gone. */
  async quit(): Promise<void> {
    await this.electron.close()
  }
}

export async function temporaryDir(): Promise<{ path: string; remove(): Promise<void> }> {
  const parent = await mkdtemp(join(tmpdir(), 'hexarch-e2e-'))
  return { path: join(parent, 'data'), remove: () => rm(parent, { recursive: true, force: true, maxRetries: 5 }) }
}

/** Demo mode appends " Demo" to the user data directory. */
export const demoLog = (dataDir: string): Promise<string> => readFile(join(`${dataDir} Demo`, 'hexarch.log'), 'utf8').catch(() => '')
