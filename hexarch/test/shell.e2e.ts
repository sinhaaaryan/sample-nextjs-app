import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { HexarchApi } from '@shared/api'
import { App, demoLog, temporaryDir } from './app'

let dir: Awaited<ReturnType<typeof temporaryDir>>
let app: App

beforeAll(async () => {
  dir = await temporaryDir()
  app = await App.start(dir.path)
  await app.snapshot()
})
afterAll(async () => {
  await app?.quit()
  await dir?.remove()
})

describe('the page', () => {
  it('is served from a secure, isolated origin without Node', async () => {
    const page = await app.page.evaluate(() => ({
      href: location.href, secure: isSecureContext, isolated: crossOriginIsolated,
      node: typeof (globalThis as Record<string, unknown>).require + typeof (globalThis as Record<string, unknown>).process,
    }))
    expect(page).toEqual({ href: 'app://hexarch/index.html', secure: true, isolated: true, node: 'undefinedundefined' })
  })

  it('cannot run injected scripts or reach other hosts', async () => {
    const result = await app.page.evaluate(async () => {
      const script = document.createElement('script')
      script.textContent = 'window.__injected = true'
      document.body.append(script)
      const reach = (url: string): Promise<string> => fetch(url).then((r) => `status ${r.status}`, () => 'blocked')
      return {
        injected: '__injected' in window,
        elsewhere: await reach('https://example.com/'),
        traversal: await reach('app://hexarch/..%2f..%2fpackage.json'),
        own: await reach('app://hexarch/index.html'),
      }
    })
    expect(result).toEqual({ injected: false, elsewhere: 'blocked', traversal: 'status 404', own: 'status 200' })
  })

  it('can start a blob worker, which speech recognition needs', async () => {
    const answer = await app.page.evaluate(() => new Promise((resolve) => {
      const worker = new Worker(URL.createObjectURL(new Blob(['postMessage("up")'])))
      worker.onmessage = (event) => resolve(event.data)
      worker.onerror = () => resolve('failed')
    }))
    expect(answer).toBe('up')
  })

  it('cannot navigate away or open windows', async () => {
    const opened = await app.page.evaluate(() => {
      location.href = 'https://example.com/'
      return window.open('https://example.com/') === null
    })
    await new Promise((r) => setTimeout(r, 300))
    expect(opened).toBe(true)
    expect(app.page.url()).toBe('app://hexarch/index.html')
    expect(app.electron.windows()).toHaveLength(1)
  })

  it('may use the microphone, write text to the clipboard, and nothing else', async () => {
    const states = await app.page.evaluate(async () => {
      const names = ['microphone', 'clipboard-write', 'clipboard-read', 'camera', 'geolocation', 'notifications', 'midi', 'local-fonts']
      return Object.fromEntries(await Promise.all(names.map(async (name) =>
        [name, (await navigator.permissions.query({ name: name as PermissionName })).state] as const)))
    })
    expect(states).toEqual({
      microphone: 'granted', 'clipboard-write': 'granted',
      'clipboard-read': 'denied', camera: 'denied', geolocation: 'denied', notifications: 'denied', midi: 'denied', 'local-fonts': 'denied',
    })
  })

  it('copies on a click but cannot read the clipboard back', async () => {
    await app.page.evaluate(() => {
      const button = document.createElement('button')
      button.style.cssText = 'position:fixed;inset:0;z-index:2147483647'
      button.onclick = async () => {
        const wrote = await navigator.clipboard.writeText('from the page').then(() => 'wrote', String)
        const read = await navigator.clipboard.readText().then(() => 'read', () => 'refused')
        button.remove()
        Object.assign(window, { copied: [wrote, read] })
      }
      document.body.append(button)
    })
    await app.page.mouse.click(400, 300)
    const copied = await app.page.waitForFunction(() => (window as { copied?: string[] }).copied)
    expect(await copied.jsonValue()).toEqual(['wrote', 'refused'])
    expect(await app.electron.evaluate(({ clipboard }) => clipboard.readText())).toBe('from the page')
  })
})

describe('the bridge', () => {
  it('rejects what is not valid with a plain message', async () => {
    const failure = (run: (api: HexarchApi) => Promise<unknown>): Promise<string> =>
      app.api<unknown>(run).then(() => 'resolved', (error: Error) => error.message)
    expect(await failure((api) => api.openExternal('file:///etc/passwd'))).toContain('Only web links can be opened.')
    expect(await failure((api) => api.revealPath('/no/such/file'))).toContain('no longer exists')
    expect(await failure((api) => api.query('__proto__' as never, {} as never))).toContain('not valid')
    expect(await failure((api) => api.terminal.open({ unitId: 'nobody', kind: 'shell', cols: 80, rows: 24 }))).toContain('no longer exists')
    expect(await failure((api) => api.terminal.open({ unitId: 'nobody', kind: 'root' as never, cols: 80, rows: -1 }))).toContain('not valid')
  })

  it('delivers menu items chosen before the page listens', async () => {
    await app.electron.evaluate(({ Menu }) => Menu.getApplicationMenu()!.getMenuItemById('ledger')!.click())
    // The HUD may have taken the first one already, so listen before choosing another.
    const item = app.api((api) => new Promise((resolve) => { api.onMenu(resolve) }))
    await new Promise((r) => setTimeout(r, 200))
    await app.electron.evaluate(({ Menu }) => Menu.getApplicationMenu()!.getMenuItemById('overview')!.click())
    expect(['ledger', 'overview']).toContain(await item)
  })
})

describe('terminals', () => {
  /** The engine's own UI is only available while the unit is not in a turn. */
  const idleUnit = (): Promise<string> => app.until('an idle unit', ({ units }) => units.find((u) => u.status === 'idle' || u.status === 'dormant')?.id)

  /** Opens a terminal, types, and waits for text and optionally the exit. */
  const session = (kind: 'shell' | 'engine', input: string, expected: string, exit: boolean): Promise<{ output: string; code?: number }> =>
    idleUnit().then((unitId) => app.api((api, arg: { unitId: string; kind: 'shell' | 'engine'; input: string; expected: string; exit: boolean }) =>
      new Promise<{ output: string; code?: number }>((resolve, reject) => {
        let id = ''
        let output = ''
        const timer = setTimeout(() => reject(new Error(`Only got: ${output}`)), 10_000)
        const done = (code?: number): void => { clearTimeout(timer); resolve({ output, code }) }
        api.terminal.onData((from, data) => {
          if (from !== id) return
          output += data
          if (!arg.exit && output.includes(arg.expected)) { api.terminal.close(id); done() }
        })
        api.terminal.onExit((from, code) => { if (from === id && arg.exit) done(code) })
        api.terminal.open({ unitId: arg.unitId, kind: arg.kind, cols: 100, rows: 30 }).then((opened) => {
          id = opened.terminalId
          api.terminal.write(id, arg.input)
        }, reject)
      }), { unitId, kind, input, expected, exit }))

  it('runs a login shell in the unit\'s directory', async () => {
    const { output, code } = await session('shell', 'pwd; stty size; echo "[$ELECTRON_RUN_AS_NODE$CLAUDECODE]"; exit 7\r', '', true)
    expect(output).toContain(' Demo/projects/')
    expect(output).toContain('30 100')
    expect(output).toContain('[]')
    expect(code).toBe(7)
  })

  it('opens the engine\'s own UI', async () => {
    const { output } = await session('engine', 'hello\r', 'You said: hello', false)
    expect(output).toContain('Simulated agent')
  })

  it('kills them when the window reloads', async () => {
    const { units } = await app.snapshot()
    const pid = await app.api((api, unitId: string) => new Promise<number>((resolve, reject) => {
      let output = ''
      api.terminal.onData((_id, data) => {
        output += data
        const match = /pid=(\d+)/.exec(output)
        if (match) resolve(Number(match[1]))
      })
      api.terminal.open({ unitId, kind: 'shell', cols: 80, rows: 24 }).then(({ terminalId }) => api.terminal.write(terminalId, 'echo "pid=$$"\r'), reject)
    }), units[0]!.id)
    const alive = (): boolean => { try { process.kill(pid, 0); return true } catch { return false } }
    expect(alive()).toBe(true)
    await app.page.reload()
    await app.page.waitForFunction(() => 'hexarch' in window)
    for (let i = 0; i < 60 && alive(); i++) await new Promise((r) => setTimeout(r, 50))
    expect(alive()).toBe(false)
    expect((await app.snapshot()).units.length).toBe(units.length)
  })
})

it('logged nothing unexpected', async () => {
  expect(await demoLog(dir.path)).not.toMatch(/uncaught|unhandled|preload failed/i)
})
