import { afterEach, describe, expect, it } from 'vitest'
import type { FakeSession } from './fake-engine'
import { Bench, cleanUp, pause, temporaryRepo, until, write } from './test-realm'

afterEach(cleanUp)

/** Longer than the realm waits for a turn to start (60 ms in tests). */
const LULL = 130

async function withOffer(prepare?: (bench: Bench, id: string, session: FakeSession) => Promise<void>, path?: string) {
  const bench = await Bench.start(path)
  const { id, session } = await bench.working()
  await prepare?.(bench, id, session)
  const offer = session.offer()
  session.finish('Here is the plan. Shall I implement it?')
  const answer = (optionId = 'go') => bench.realm.execute({ type: 'unit.respond', unitId: id, requestId: offer, response: { optionId } })
  return { bench, id, session, offer, answer }
}

describe('a standing request', () => {
  it('outlives its turn as the one thing to look at', async () => {
    const { bench, id, session, answer } = await withOffer()
    await pause(LULL)
    expect(bench.loops()).toMatchObject([{ kind: 'plan', weight: 'attention', state: 'open', title: 'Ada has a plan ready: Rewrite the parser' }])
    expect(bench.unit(id)).toMatchObject({ status: 'waiting', requests: [{ standing: true }] })
    expect(await bench.fails({ type: 'turn.end' })).toMatch(/1 loop/)
    session.onRespond = (requestId) => {
      session.emit({ type: 'request-resolved', requestId })
      session.start()
    }
    expect(await answer()).toMatchObject({ ok: true })
    expect(bench.loops()).toEqual([])
    expect((await bench.closedLoops()).at(-1)!.resolution).toEqual({ how: 'answered', by: 'you', note: 'Implement' })
    session.finish('Implemented.')
    expect(bench.kinds()).toEqual(['report'])
  })

  it('survives an interrupted turn, and errors and open steps still open their own loops', async () => {
    const bench = await Bench.start()
    const { id, session } = await bench.working()
    session.offer()
    await bench.do({ type: 'unit.interrupt', unitId: id })
    expect(bench.kinds()).toEqual(['plan'])
    await bench.order(id, 'x')
    await until(() => session.running)
    session.end('error', 'boom')
    expect(bench.kinds()).toEqual(['error', 'plan'])
    await bench.order(id, 'x')
    await until(() => session.running)
    session.emit({ type: 'todos', todos: [{ id: '1', text: 'Step', status: 'pending' }] })
    session.finish('Done.')
    expect(bench.kinds()).toEqual(['plan', 'unfinished'])
  })

  it('leaves a working unit working, and able to stall', async () => {
    const bench = await Bench.start()
    const { id, session } = await bench.working()
    session.offer()
    expect(bench.unit(id).status).toBe('working')
    bench.clock += 11 * 60_000
    bench.realm.tick()
    expect(bench.kinds()).toEqual(['plan', 'stalled'])
  })

  it('takes the place of the report when it arrives just after the turn, but not of an older question', async () => {
    const bench = await Bench.start()
    const { session } = await bench.working()
    session.finish('Which colour do you want?')
    session.start()
    session.finish('Background job done.')
    expect(bench.kinds()).toEqual(['reply', 'report'])
    session.offer()
    expect(bench.kinds()).toEqual(['reply', 'plan'])
    expect((await bench.closedLoops()).at(-1)).toMatchObject({ kind: 'report', resolution: { how: 'resolved', by: 'agent' } })
  })

  it('leaves the report alone when it arrives much later', async () => {
    const bench = await Bench.start()
    const { session } = await bench.working()
    session.finish('Done.')
    bench.clock += 60_000
    session.offer()
    expect(bench.kinds()).toEqual(['report', 'plan'])
  })

  it('gives the report back when the engine withdraws the request and nothing follows', async () => {
    const { bench, session, offer } = await withOffer()
    session.emit({ type: 'request-resolved', requestId: offer })
    expect(bench.loops()).toEqual([])
    expect((await until(() => bench.loops()[0])).title).toBe('Ada asks: Shall I implement it?')
  })

  it('lets uncommitted changes be noticed', async () => {
    const repo = temporaryRepo()
    const { bench } = await withOffer(async () => write(repo, { 'x.txt': 'x' }), repo)
    await until(() => bench.realm.snapshot().loops.some((loop) => loop.kind === 'changes'))
  })
})

describe('orders beside a standing request', () => {
  it('go straight through to an idle unit, and count as an answer only if the engine says so', async () => {
    const { bench, id, session, offer } = await withOffer()
    await bench.order(id, 'Use a generator instead', 'queue')
    await until(() => session.sent.length === 2)
    expect(session.answers).toEqual([])
    expect(bench.kinds()).toEqual(['plan'])
    expect(bench.unit(id).status).toBe('working')
    session.emit({ type: 'request-resolved', requestId: offer })
    expect(bench.loops()).toEqual([])
    expect((await bench.closedLoops()).at(-1)!.resolution).toEqual({ how: 'resolved', by: 'agent' })
    await pause(LULL)
    expect(bench.loops()).toEqual([])
  })

  it('go straight through into a running turn, unless something else holds the engine up', async () => {
    const bench = await Bench.start()
    const { id, session } = await bench.working()
    session.offer()
    await bench.order(id, 'one')
    await until(() => session.sent.length === 2)
    const blocking = session.ask('ls')
    expect(bench.unit(id).status).toBe('waiting')
    await bench.order(id, 'two')
    await pause()
    expect(session.sent).toHaveLength(2)
    await bench.do({ type: 'unit.respond', unitId: id, requestId: blocking, response: { optionId: 'yes' } })
    await until(() => session.sent.length === 3)
    expect(bench.kinds()).toEqual(['plan'])
  })
})

describe('the queue and the backlog', () => {
  const queued = (bench: Bench, id: string) => bench.order(id, 'then deploy', 'queue').then(() => {})

  it('wait for the answer, and for the turn it starts', async () => {
    const { bench, id, session, answer } = await withOffer(queued)
    await pause(LULL)
    expect(session.sent).toHaveLength(1)
    expect(bench.unit(id).queue).toHaveLength(1)
    expect(await bench.fails({ type: 'unit.order', unitId: id, text: '', via: 'text' })).toBe('Ada is still waiting for your verdict on its plan.')
    // The engine reports the request early, takes longer than the lull to answer, and only then starts.
    session.onRespond = async (requestId) => {
      session.emit({ type: 'request-resolved', requestId })
      await pause(LULL)
      setTimeout(() => session.start(), 20)
    }
    await answer()
    await until(() => session.running)
    expect(session.sent).toHaveLength(1)
    await pause(LULL)
    expect(session.sent).toHaveLength(1)
    session.finish('Implemented.')
    await until(() => session.sent.length === 2)
    expect(session.texts[1]).toBe('then deploy')
    expect(bench.loops()).toEqual([])
  })

  it.each([
    ['answered', async (_: Bench, answer: () => Promise<unknown>) => void (await answer())],
    ['dismissed', async (bench: Bench) => void (await bench.do({ type: 'loop.close', loopId: bench.loops()[0]!.id }))],
  ])('go on when it is %s and no turn follows', async (_, settle) => {
    const { bench, session, answer } = await withOffer(queued)
    await settle(bench, () => answer('stay'))
    expect(session.sent).toHaveLength(1)
    await until(() => session.sent.length === 2)
    expect(bench.loops()).toEqual([])
  })

  it('stay put while another request is open or an error has not been seen', async () => {
    const { bench, id, session, answer } = await withOffer(queued)
    const other = session.offer('Another')
    await answer('stay')
    await pause(LULL)
    expect(session.sent).toHaveLength(1)
    session.start()
    session.end('error', 'boom')
    session.emit({ type: 'request-resolved', requestId: other })
    await pause(LULL)
    expect(session.sent).toHaveLength(1)
    expect(bench.kinds(id)).toEqual(['error'])
  })

  it('do not run over it when the turn ends, nor when the user assigns an order', async () => {
    const { bench, id, session, answer } = await withOffer()
    for (const text of ['one', 'two']) await bench.do({ type: 'backlog.add', cityId: bench.cityId, text })
    await bench.do({ type: 'loop.snooze', loopId: bench.loops()[0]!.id, snooze: { untilTurn: 9 } })
    await bench.do({ type: 'turn.end' })
    const backlog = bench.realm.snapshot().cities[0]!.backlog
    expect(backlog).toHaveLength(2)
    await bench.do({ type: 'backlog.assign', cityId: bench.cityId, orderId: backlog[0]!.id, unitId: id })
    await pause(LULL)
    expect(session.sent).toHaveLength(1)
    await answer('stay')
    await until(() => session.sent.length === 2)
    expect(session.texts[1]).toBe('one')
  })
})

describe('a standing request can always be cleared', () => {
  it('by closing its loop, for good', async () => {
    const { bench, id, session, offer } = await withOffer()
    await bench.do({ type: 'loop.close', loopId: bench.loops()[0]!.id, note: 'not now' })
    expect((await bench.closedLoops()).at(-1)!.resolution).toEqual({ how: 'dismissed', by: 'you', note: 'not now' })
    session.offer('Rewrite the parser', offer)
    await pause(LULL)
    expect(bench.loops()).toEqual([])
    expect(bench.unit(id)).toMatchObject({ status: 'idle', requests: [] })
  })

  it('when the engine hangs: an error says what the question was, and the next order resumes', async () => {
    const { bench, id, session, answer } = await withOffer()
    session.onRespond = () => new Promise(() => {})
    expect(await answer()).toMatchObject({ ok: false, error: 'Claude Code did not take the answer.' })
    expect(bench.loops()).toMatchObject([{ kind: 'error', detail: expect.stringContaining('It was waiting for your verdict on its plan') }])
    expect(session.closed).toBe(true)
    await bench.order(id, 'Implement it')
    await until(() => bench.claude.sessions.length === 2)
    expect(bench.claude.last.options.resume).toBe(session.sessionId)
    expect(bench.loops()).toEqual([])
  })

  it('when the engine refuses: once is worth another try, twice is not', async () => {
    const { bench, session, answer } = await withOffer()
    session.onRespond = () => Promise.reject(new Error('not connected'))
    expect(await answer()).toMatchObject({ ok: false, error: 'not connected' })
    expect(bench.kinds()).toEqual(['plan'])
    expect(await answer()).toMatchObject({ ok: false })
    expect(bench.kinds()).toEqual(['error'])
  })

  it('without disturbing a turn that is running', async () => {
    const bench = await Bench.start()
    const { id, session } = await bench.working()
    const requestId = session.offer()
    session.onRespond = () => new Promise(() => {})
    await bench.fails({ type: 'unit.respond', unitId: id, requestId, response: { optionId: 'go' } })
    expect(session.closed).toBe(false)
    expect(bench.unit(id)).toMatchObject({ status: 'working', requests: [] })
    expect(bench.kinds()).toEqual(['error'])
  })

  it('when the engine quits, idle or in the middle of the answer', async () => {
    const { bench, session } = await withOffer()
    session.emit({ type: 'closed' })
    expect(bench.loops()).toMatchObject([{ kind: 'error', detail: expect.stringContaining('your verdict on its plan') }])

    const other = await withOffer()
    other.session.onRespond = () => {
      other.session.emit({ type: 'closed', error: 'crashed' })
      return new Promise(() => {})
    }
    expect(await other.answer()).toMatchObject({ ok: false, error: 'Claude Code quit before the answer arrived.' })
    expect(other.bench.kinds()).toEqual(['error'])
  })

  it('when a turn beside it has to be stopped by force, without losing the question silently', async () => {
    const bench = await Bench.start()
    const { id, session } = await bench.working()
    session.offer()
    session.onInterrupt = () => new Promise(() => {})
    await bench.do({ type: 'unit.interrupt', unitId: id })
    expect(bench.loops()).toMatchObject([{ kind: 'error', title: 'Ada had to be stopped by force while waiting for your verdict on its plan' }])
    expect(bench.unit(id).requests).toEqual([])
  })

  it('by a swap, after which the queue still waits for an order; and a restart turns it into an error', async () => {
    const { bench, id } = await withOffer((b, unitId) => b.order(unitId, 'then deploy', 'queue').then(() => {}))
    await expect(bench.realm.terminalCommand(id)).rejects.toThrow('Ada is waiting for your verdict on its plan')
    const after = await bench.crash()
    expect(after.loops()).toMatchObject([{ kind: 'error', title: 'Ada was waiting for your verdict on its plan when Hexarch closed' }])
    await bench.do({ type: 'unit.swap', unitId: id, engine: 'codex' })
    await pause(LULL)
    expect(bench.loops()).toEqual([])
    expect(bench.codex.last.sent).toEqual([])
    expect(bench.unit(id).queue).toHaveLength(1)
  })
})
