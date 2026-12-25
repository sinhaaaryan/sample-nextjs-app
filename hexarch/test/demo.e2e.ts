import { execFileSync } from 'node:child_process'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { RealmEvent } from '@shared/commands'
import { App, demoLog, temporaryDir } from './app'

let dir: Awaited<ReturnType<typeof temporaryDir>>
let app: App

beforeAll(async () => {
  dir = await temporaryDir()
  app = await App.start(dir.path)
})
afterAll(async () => {
  await app?.quit()
  await dir?.remove()
})

const spawn = async (order: string, stance: 'ask' | 'edits' | 'full' = 'ask'): Promise<string> => {
  const { cities } = await app.snapshot()
  const { unitId } = await app.dispatch({ type: 'unit.spawn', cityId: cities[0]!.id, config: { stance }, order })
  return unitId!
}

it('starts with a living map and only the simulated engine', async () => {
  const snapshot = await app.until('the opening moves', ({ loops }) => loops.some((l) => l.weight === 'blocking'))
    .then(() => app.snapshot())
  expect(snapshot.demo).toBe(true)
  expect(snapshot.engines.map((engine) => engine.id)).toEqual(['sim'])
  expect(snapshot.settings.defaultEngine).toBe('sim')
  expect(snapshot.cities.map((city) => city.name)).toEqual(['Lantern', 'Tidewater', 'Fieldnotes'])
  expect(snapshot.cities.every((city) => city.git?.branch === 'main')).toBe(true)
  expect(snapshot.units).toHaveLength(7)
})

it('a permission request opens a blocking loop, and answering it closes the loop', async () => {
  const seen = app.api((api) => new Promise<string>((resolve) => {
    api.onEvent((event: RealmEvent) => { if (event.type === 'loop-opened' && event.loop.title.includes('npm install')) resolve(event.loop.id) })
  }))
  await new Promise((r) => setTimeout(r, 100))
  const unitId = await spawn('[sim:permission]')
  const loop = await app.loopOf(unitId, 'permission')
  expect(loop.weight).toBe('blocking')
  expect(await seen).toBe(loop.id)
  const unit = (await app.snapshot()).units.find((u) => u.id === unitId)!
  expect(unit.status).toBe('waiting')
  expect(unit.requests).toMatchObject([{ kind: 'permission', tool: { command: 'npm install' } }])

  await app.dispatch({ type: 'unit.respond', unitId, requestId: unit.requests[0]!.id, response: { optionId: 'allow' } })
  await app.until('the loop to close', ({ loops }) => !loops.some((l) => l.id === loop.id && l.state === 'open'))
  await app.until('the unit to finish', ({ units }) => units.find((u) => u.id === unitId)?.status === 'idle')
  const items = await app.api((api, id: string) => api.query('transcript', { unitId: id }), unitId)
  expect(items.map((item) => item.type)).toEqual(['user', 'assistant', 'tool', 'assistant', 'turn-end'])
  expect(items.find((item) => item.type === 'tool')).toMatchObject({ status: 'done', output: expect.stringContaining('added 214 packages') })
})

it('questions, forms and plans are answered the same way', async () => {
  const unitId = await spawn('[sim:question] [sim:form] [sim:plan]', 'full')
  const answer = async (kind: 'question' | 'form' | 'plan', response: object): Promise<void> => {
    await app.loopOf(unitId, kind)
    const { units } = await app.snapshot()
    await app.dispatch({ type: 'unit.respond', unitId, requestId: units.find((u) => u.id === unitId)!.requests[0]!.id, response })
  }
  await answer('question', { answers: { compat: ['Keep the signature'], extras: ['Tests'] } })
  await answer('form', { optionId: 'accept', answers: { title: 'Follow-up' } })
  await answer('plan', { optionId: 'reject', message: 'Smaller steps' })
  await app.until('the end of the turn', ({ units }) => units.find((u) => u.id === unitId)?.status === 'idle')
  const { units } = await app.snapshot()
  expect(units.find((u) => u.id === unitId)!.usage.outputTokens).toBeGreaterThan(0)
})

it('edits are real: they show up in the diff and can be committed', async () => {
  const { cities, units } = await app.snapshot()
  const city = cities.find((c) => c.name === 'Tidewater')!
  await app.until('Tidewater to change', (s) => s.cities.find((c) => c.id === city.id)?.git?.changedFiles)
  await app.until('Tidewater to rest', (s) => !s.units.some((u) => u.cityId === city.id && ['working', 'starting'].includes(u.status)))
  const { files, state } = await app.api((api, cityId: string) => api.query('diff', { cityId }), city.id)
  expect(files.map((d) => d.path)).toContain('tidewater/load.py')
  await app.dispatch({ type: 'city.commit', cityId: city.id, message: 'Close the file', state })
  expect(execFileSync('git', ['log', '--format=%s', '-1'], { cwd: city.path, encoding: 'utf8' }).trim()).toBe('Close the file')
  expect(units.length).toBeGreaterThan(0)
})

describe('ending the turn', () => {
  it('is refused while loops need you, and can be forced', async () => {
    const unitId = await spawn('[sim:permission]')
    await app.loopOf(unitId, 'permission')
    const before = (await app.snapshot()).turn.number
    const refused = await app.api((api) => api.dispatch({ type: 'turn.end' }))
    expect(refused).toMatchObject({ ok: false, error: expect.stringMatching(/loop/) })
    expect((await app.snapshot()).turn.number).toBe(before)

    await app.dispatch({ type: 'turn.end', force: true })
    const { turn, loops } = await app.snapshot()
    expect(turn.number).toBe(before + 1)
    expect(loops.some((l) => l.unitId === unitId && l.state === 'open')).toBe(true)
    const { turns } = await app.api((api) => api.query('ledger', {}))
    expect(turns.find((t) => t.number === before)!.carriedOver).toBeGreaterThan(0)
  })

  it('works without force once nothing is open', async () => {
    const deadline = Date.now() + 40_000
    for (;;) {
      const { loops, units } = await app.snapshot()
      const open = loops.filter((l) => l.state === 'open' && l.weight !== 'housekeeping')
      if (open.length === 0) break
      if (Date.now() > deadline) throw new Error(`Still open: ${JSON.stringify(open)}`)
      for (const loop of open) {
        const request = units.find((u) => u.id === loop.unitId)?.requests.find((r) => r.id === loop.requestId)
        // Either can lose a race with the agent, which is what the next round is for.
        if (request) await app.dispatch({ type: 'unit.respond', unitId: loop.unitId!, requestId: request.id, response: 'options' in request ? { optionId: request.options.find((o) => o.role === 'deny')!.id } : request.kind === 'form' ? { optionId: 'decline' } : { answers: { compat: ['Keep the signature'], extras: ['Tests'] } } }).catch(() => {})
        else if (loop.weight !== 'blocking') await app.dispatch({ type: 'loop.close', loopId: loop.id }).catch(() => {})
      }
      await new Promise((r) => setTimeout(r, 100))
    }
    const { turn } = await app.snapshot()
    await app.dispatch({ type: 'turn.end' })
    expect((await app.snapshot()).turn.number).toBe(turn.number + 1)
  })
})

it('keeps everything across a restart', async () => {
  const unitId = await spawn('[sim:report]')
  await app.dispatch({ type: 'unit.rename', unitId, name: 'Scout 7' })
  await app.loopOf(unitId, 'report')
  const before = await app.snapshot()
  const transcript = (a: App) => a.api((api, id: string) => api.query('transcript', { unitId: id }), unitId)
  const items = await transcript(app)

  await app.quit()
  app = await App.start(dir.path)
  const after = await app.snapshot()
  expect(after.cities.map((c) => [c.id, c.name, c.hex])).toEqual(before.cities.map((c) => [c.id, c.name, c.hex]))
  expect(after.units.map((u) => u.id)).toEqual(before.units.map((u) => u.id))
  expect(after.units.find((u) => u.id === unitId)).toMatchObject({ name: 'Scout 7', engine: 'sim' })
  expect(after.turn.number).toBe(before.turn.number)
  expect(after.loops.find((l) => l.unitId === unitId)).toMatchObject({ kind: 'report', state: 'open' })
  expect(await transcript(app)).toEqual(items)

  await app.dispatch({ type: 'unit.order', unitId, text: '[sim:reply]', via: 'text' })
  await app.loopOf(unitId, 'reply')
  expect((await transcript(app)).length).toBeGreaterThan(items.length)
})

it('quits while a unit is blocked, without leaving anything behind', async () => {
  const unitId = await spawn('[sim:permission]')
  await app.loopOf(unitId, 'permission')
  const { pid } = app.electron.process()
  const started = Date.now()
  await app.quit()
  expect(Date.now() - started).toBeLessThan(5_000)
  expect(() => process.kill(pid!, 0)).toThrow()
  expect(await demoLog(dir.path)).not.toMatch(/uncaught|unhandled|took too long|failed/i)
  app = await App.start(dir.path)
  expect((await app.snapshot()).units.some((u) => u.id === unitId)).toBe(true)
})
