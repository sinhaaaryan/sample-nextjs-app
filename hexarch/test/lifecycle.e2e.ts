import { afterEach, beforeEach, expect, it } from 'vitest'
import { App, temporaryDir } from './app'

let dir: Awaited<ReturnType<typeof temporaryDir>>
let app: App | undefined

beforeEach(async () => { dir = await temporaryDir() })
afterEach(async () => {
  await app?.quit()
  app = undefined
  await dir.remove()
})

it('has nothing simulated in it outside demo mode', async () => {
  app = await App.start(dir.path, { demo: false })
  const { demo, engines, cities, units, settings } = await app.snapshot()
  expect({ demo, cities, units }).toEqual({ demo: false, cities: [], units: [] })
  expect(engines.map((engine) => engine.id)).toEqual(['claude', 'codex'])
  expect(settings.defaultEngine).not.toBe('sim')

  const { cityId } = await app.dispatch({ type: 'city.found', path: dir.path })
  await expect(app.dispatch({ type: 'unit.spawn', cityId: cityId!, engine: 'sim', order: '[sim:report]' })).rejects.toThrow(/not available/)
  await expect(app.dispatch({ type: 'settings.update', patch: { defaultEngine: 'sim' } })).rejects.toThrow()
  expect((await app.snapshot()).units).toEqual([])
})

it('asks before quitting while units work, and takes no for an answer', async () => {
  app = await App.start(dir.path)
  const { cities } = await app.snapshot()
  const { unitId } = await app.dispatch({ type: 'unit.spawn', cityId: cities[0]!.id, order: '[sim:stall]' })
  await app.until('the unit to work', ({ units }) => units.find((u) => u.id === unitId)?.status === 'working')
  await app.electron.evaluate(({ app: electronApp, dialog }) => {
    const asked = globalThis as { asked?: string[] }
    asked.asked = []
    const original = dialog.showMessageBox
    dialog.showMessageBox = (async (options: Electron.MessageBoxOptions) => {
      asked.asked!.push(options.message)
      dialog.showMessageBox = original
      return { response: 1, checkboxChecked: false }
    }) as typeof dialog.showMessageBox
    electronApp.quit()
  })
  await new Promise((r) => setTimeout(r, 300))
  expect(await app.electron.evaluate(() => (globalThis as { asked?: string[] }).asked)).toEqual([expect.stringContaining('still working')])
  expect((await app.snapshot()).units.find((u) => u.id === unitId)?.status).toBe('working')
})

it('opens where it was closed', async () => {
  app = await App.start(dir.path)
  const bounds = { x: 40, y: 50, width: 1000, height: 640 }
  await app.electron.evaluate(({ BrowserWindow }, b) => BrowserWindow.getAllWindows()[0]!.setBounds(b), bounds)
  await new Promise((r) => setTimeout(r, 200))
  await app.quit()
  app = await App.start(dir.path)
  expect(await app.electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.getBounds())).toEqual(bounds)
})
