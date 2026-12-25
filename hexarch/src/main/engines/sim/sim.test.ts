import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { EngineAdapter, EngineEvent, EngineSession } from '@shared/engine'
import type { PendingRequest, RequestResponse, Stance, TranscriptItem } from '@shared/types'
import { createSimAdapter } from './index'
import { demoCities } from './jobs'
import { scenarios, type ScenarioName } from './scenarios'

let dir: string
let adapter: EngineAdapter
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'hexarch-sim-'))
  adapter = createSimAdapter({ sandboxDir: dir, pace: Infinity })
})
afterEach(async () => {
  await adapter.dispose()
  await rm(dir, { recursive: true, force: true })
})

async function project(root = dir): Promise<string> {
  const cwd = join(root, demoCities[0]!.dir)
  for (const [file, text] of Object.entries(demoCities[0]!.files)) {
    await mkdir(dirname(join(cwd, file)), { recursive: true })
    await writeFile(join(cwd, file), text)
  }
  return cwd
}

interface Harness {
  session: EngineSession
  events: EngineEvent[]
  order(text: string): Promise<string>
  ended(count?: number): Promise<void>
  seen(check: (event: EngineEvent) => boolean): Promise<void>
}

type Answer = (request: PendingRequest) => RequestResponse | undefined

const approve = (request: PendingRequest): RequestResponse => {
  switch (request.kind) {
    case 'permission': return { optionId: 'allow' }
    case 'plan': return { optionId: 'approve-edits' }
    case 'question': return { answers: { compat: ['Keep the signature'], extras: ['Tests', 'Docs'] } }
    case 'form': return { optionId: 'accept', answers: { title: 'T' } }
  }
}

async function start(answer: Answer = approve, { cwd = dir, stance = 'ask' as Stance, resume = undefined as string | undefined } = {}): Promise<Harness> {
  const events: EngineEvent[] = []
  let session: EngineSession | undefined
  session = await adapter.open({ unitId: 'u1', cwd, config: { stance }, resume }, (event) => {
    events.push(event)
    if (event.type !== 'request') return
    const response = answer(event.request)
    if (response) setImmediate(() => void session!.respond(event.request.id, response))
  })
  const until = async (check: () => boolean): Promise<void> => {
    for (let i = 0; i < 2000 && !check(); i++) await new Promise((r) => setTimeout(r, 1))
    if (!check()) throw new Error(`Timed out. Last events: ${JSON.stringify(events.slice(-5))}`)
  }
  return {
    session, events,
    async order(text) {
      const id = randomUUID()
      await session!.send({ id, text })
      return id
    },
    ended: (count = 1) => until(() => events.filter((e) => e.type === 'turn-ended').length >= count),
    seen: (check) => until(() => events.some(check)),
  }
}

/** Applies the transcript operations the way the realm does. */
function transcript(events: EngineEvent[]): TranscriptItem[] {
  const items = new Map<string, TranscriptItem>()
  for (const event of events) {
    if (event.type !== 'transcript') continue
    const { op } = event
    if (op.op === 'upsert') items.set(op.item.id, { ...op.item })
    else if (op.op === 'append') {
      const item = items.get(op.itemId) as Record<string, unknown> | undefined
      if (!item) throw new Error('append to an unknown item')
      item[op.field] = `${(item[op.field] as string | undefined) ?? ''}${op.text}`
    }
  }
  return [...items.values()]
}

/** The rules in src/shared/engine.ts. */
function expectContract(events: EngineEvent[]): void {
  let running = false
  const open = new Set<string>()
  for (const event of events) {
    if (event.type === 'turn-started') {
      expect(running).toBe(false)
      running = true
    } else if (event.type === 'turn-ended') {
      expect(running).toBe(true)
      expect([...open]).toEqual([])
      running = false
    } else if (event.type === 'request') {
      expect(running).toBe(true)
      open.add(event.request.id)
    } else if (event.type === 'request-resolved') {
      expect(open.delete(event.requestId)).toBe(true)
    } else if (event.type === 'closed') {
      expect(running).toBe(false)
    }
  }
  expect(running).toBe(false)
  for (const item of transcript(events)) {
    expect(['user', 'turn-end']).not.toContain(item.type)
    if (item.type === 'tool') expect(item.status).not.toBe('running')
    if (item.type === 'assistant' || item.type === 'thinking') expect(item.streaming).toBe(false)
  }
  const escorts = new Map(events.flatMap((e) => (e.type === 'escort' ? [[e.escort.id, e.escort.status] as const] : [])))
  expect([...escorts.values()]).not.toContain('working')
}

const names = (Object.keys(scenarios) as ScenarioName[]).filter((name) => name !== 'stall')

describe('contract', () => {
  for (const name of names) {
    it(`${name}: answered`, async () => {
      const h = await start()
      await h.order(`Please [sim:${name}]`)
      await h.ended()
      expectContract(h.events)
      const outcome = h.events.find((e) => e.type === 'turn-ended')!
      expect(outcome).toMatchObject({ outcome: name === 'error' || name === 'crash' ? 'error' : 'completed' })
    })

    it(`${name}: refused`, async () => {
      const h = await start((request) => (request.kind === 'question' ? { answers: {} } : request.kind === 'form' ? { optionId: 'decline' } : { optionId: request.kind === 'plan' ? 'reject' : 'deny', message: 'No' }))
      await h.order(`[sim:${name}]`)
      await h.ended()
      expectContract(h.events)
    })
  }

  it('covers every request kind and every item type an engine writes', async () => {
    const h = await start()
    await h.order(names.filter((name) => name !== 'error' && name !== 'crash').map((name) => `[sim:${name}]`).join(' '))
    await h.ended()
    await h.order('[sim:error]')
    await h.ended(2)
    expectContract(h.events)
    expect(new Set(h.events.flatMap((e) => (e.type === 'request' ? [e.request.kind] : [])))).toEqual(new Set(['permission', 'question', 'plan', 'form']))
    expect(new Set(transcript(h.events).map((item) => item.type))).toEqual(new Set(['assistant', 'thinking', 'tool', 'plan', 'notice', 'compaction']))
    for (const type of ['todos', 'escort', 'usage', 'context', 'suggestion', 'activity']) expect(h.events.some((e) => e.type === type), type).toBe(true)
  })

  it('interrupting closes an open request', async () => {
    const h = await start(() => undefined)
    await h.order('[sim:permission]')
    await h.seen((e) => e.type === 'request')
    await h.session.interrupt()
    expectContract(h.events)
    expect(h.events.at(-1)).toMatchObject({ type: 'turn-ended', outcome: 'interrupted' })
    await h.order('[sim:report]')
    await h.ended(2)
    expectContract(h.events)
  })

  it('interrupting at any moment leaves nothing open', async () => {
    adapter = createSimAdapter({ sandboxDir: dir, pace: 40 })
    const h = await start()
    for (let i = 0; i < 25; i++) {
      await h.order(i % 2 ? '[sim:escorts]' : '[sim:build]')
      await new Promise((r) => setTimeout(r, i * 4))
      await h.session.interrupt()
    }
    expectContract(h.events)
    expect(h.events.filter((e) => e.type === 'turn-ended').length).toBe(h.events.filter((e) => e.type === 'turn-started').length)
  })

  it('crash and close end the turn first, then the process', async () => {
    const crashed = await start()
    await crashed.order('[sim:crash]')
    await crashed.seen((e) => e.type === 'closed')
    expect(crashed.events.slice(-2)).toMatchObject([{ type: 'turn-ended', outcome: 'error' }, { type: 'closed', error: expect.any(String) }])
    await expect(crashed.order('again')).rejects.toThrow()

    const closed = await start(() => undefined)
    await closed.order('[sim:question]')
    await closed.seen((e) => e.type === 'request')
    await closed.session.close()
    expectContract(closed.events)
    expect(closed.events.at(-1)).toEqual({ type: 'closed' })
  })

  it('refuses answers that make no sense', async () => {
    const h = await start(() => undefined)
    await h.order('[sim:permission]')
    await h.seen((e) => e.type === 'request')
    const { request } = h.events.find((e) => e.type === 'request')!
    await expect(h.session.respond(request.id, { optionId: 'nope' })).rejects.toThrow()
    await expect(h.session.respond('unknown', { optionId: 'allow' })).rejects.toThrow()
    await h.session.respond(request.id, { optionId: 'deny' })
    await h.ended()
    expectContract(h.events)
  })
})

describe('steering', () => {
  it('wakes a stalled turn and runs a directive in the same turn', async () => {
    const h = await start()
    await h.order('[sim:stall]')
    await h.seen((e) => e.type === 'activity' && e.text.startsWith('Running'))
    await h.order('Never mind [sim:form]')
    await h.ended()
    expectContract(h.events)
    expect(h.events.filter((e) => e.type === 'turn-started')).toHaveLength(1)
    expect(h.events.some((e) => e.type === 'request')).toBe(true)
  })

  it('is never lost, whenever it arrives', async () => {
    adapter = createSimAdapter({ sandboxDir: dir, pace: 200 })
    for (let delay = 0; delay < 30; delay++) {
      const h = await start()
      await h.order('[sim:report]')
      await new Promise((r) => setTimeout(r, delay))
      if (delay % 3 === 0) void h.session.interrupt()
      await h.order('remember the milk [sim:report]')
      // A turn of its own starts just after send() returns.
      await new Promise((r) => setTimeout(r, 5))
      const count = (type: EngineEvent['type']): number => h.events.filter((e) => e.type === type).length
      await h.seen(() => count('turn-started') === count('turn-ended'))
      const noted = transcript(h.events).some((i) => i.type === 'assistant' && i.text.includes('remember the milk'))
      if (delay % 3 !== 0) expect(count('turn-started') === 2 || noted, `delay ${delay}`).toBe(true)
      await h.session.close()
      expectContract(h.events)
    }
  })
})

describe('edits', () => {
  it('really change files inside the sandbox', async () => {
    const cwd = await project()
    const h = await start(approve, { cwd })
    await h.order('Fix the rounding of the discount [sim:build]')
    await h.ended()
    expect(await readFile(join(cwd, 'src/checkout.ts'), 'utf8')).toContain('Math.round')
    const { request } = h.events.find((e) => e.type === 'request')!
    const patch = request.kind === 'permission' ? request.tool.diffs![0]! : undefined
    expect(patch).toMatchObject({ path: 'src/checkout.ts', insertions: 1, deletions: 1 })
    expect(patch!.patch).toMatch(/^@@ -\d+,\d+ \+\d+,\d+ @@\n/)
  })

  it('never touch files outside it, not even through a link', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'hexarch-real-'))
    const cwd = await project(outside)
    await symlink(outside, join(dir, 'link'))
    for (const path of [cwd, join(dir, 'link', demoCities[0]!.dir)]) {
      const h = await start(approve, { cwd: path, stance: 'full' })
      await h.order('Fix the rounding [sim:build]')
      await h.ended()
    }
    for (const [file, text] of Object.entries(demoCities[0]!.files)) expect(await readFile(join(cwd, file), 'utf8')).toBe(text)
    await rm(outside, { recursive: true })
  })

  it('every job of every demo city applies to its files', () => {
    for (const { files, jobs } of demoCities) {
      for (const { edit, read } of jobs) {
        expect(files[edit.file]?.split(edit.find)).toHaveLength(2)
        expect(files).toHaveProperty([read])
      }
    }
  })
})

it('asks according to the stance', async () => {
  const asked = async (stance: Stance): Promise<string[]> => {
    const h = await start(approve, { stance })
    await h.order('[sim:build]')
    await h.ended()
    return h.events.flatMap((e) => (e.type === 'request' && e.request.kind === 'permission' ? [e.request.tool.kind] : []))
  }
  expect(await asked('ask')).toEqual(['edit', 'command'])
  expect(await asked('edits')).toEqual(['command'])
  expect(await asked('full')).toEqual([])
})

it('repeats itself for the same seed', async () => {
  const play = async (): Promise<string> => {
    adapter = createSimAdapter({ sandboxDir: dir, seed: 7, pace: Infinity })
    const h = await start()
    for (const [index, text] of ['Fix the flaky test', 'Add validation', 'What does this do?', 'Tidy up'].entries()) {
      await h.session.send({ id: `order-${index}`, text })
      await h.ended(index + 1)
    }
    return JSON.stringify(h.events, (key, value: unknown) => (['at', 'createdAt', 'startedAt', 'endedAt', 'durationMs'].includes(key) ? 0 : value))
  }
  expect(await play()).toBe(await play())
})

describe('sessions and actions', () => {
  it('forks, rewinds and reads back a session', async () => {
    const h = await start()
    await h.order('[sim:report] one')
    await h.ended()
    const second = await h.order('[sim:report] two')
    await h.ended(2)
    const { forkedSessionId } = await h.session.act('fork', {})
    expect(await h.session.act('rewind', { checkpoint: second })).toMatchObject({ rewoundToItemId: second })
    const users = async (id: string): Promise<string[]> => (await adapter.readSession(id, dir)).flatMap((i) => (i.type === 'user' ? [`${i.via}:${i.text}`] : []))
    expect(await users(h.session.sessionId!)).toEqual(['history:[sim:report] one'])
    expect(await users(forkedSessionId!)).toHaveLength(2)
    expect((await adapter.listSessions(dir)).map((s) => s.sessionId)).toContain(forkedSessionId)
    await expect(h.session.act('rewind', { checkpoint: 'x' })).rejects.toThrow()
    await expect(h.session.act('nope', {})).rejects.toThrow()
  })

  it('compact and review run as turns', async () => {
    const h = await start()
    await h.session.act('compact', {})
    await expect(h.session.act('review', { target: 'x' })).rejects.toThrow(/Wait/)
    await h.ended()
    await h.session.act('review', { target: 'the last commit' })
    await h.ended(2)
    expectContract(h.events)
  })
})
