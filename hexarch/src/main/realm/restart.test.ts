import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Bench, cleanUp, pause, temporaryRepo, until, write } from './test-realm'

afterEach(cleanUp)

describe.each(['restart', 'crash'] as const)('after a %s', (how) => {
  const again = async (bench: Bench): Promise<Bench> => {
    if (how === 'crash') return bench.crash()
    await bench.restart()
    return bench
  }

  it('everything is where it was, and units wake with their session', async () => {
    let bench = await Bench.start()
    const { id, session } = await bench.working()
    session.finish('Done.')
    await bench.do({ type: 'backlog.add', cityId: bench.cityId, text: 'later' })
    await bench.do({ type: 'settings.update', patch: { stallMinutes: 7 } })
    await bench.do({ type: 'loop.snooze', loopId: bench.loops()[0]!.id, snooze: { untilTurn: 2 } })
    const before = bench.realm.snapshot()
    const transcript = await bench.transcript(id)
    bench = await again(bench)
    const after = bench.realm.snapshot()
    expect(after).toEqual({ ...before, units: before.units.map((unit) => ({ ...unit, status: 'dormant' })) })
    expect(await bench.transcript(id)).toEqual(transcript)
    expect(bench.loops()[0]!.state).toBe('snoozed')
    await bench.do({ type: 'turn.end' })
    expect(bench.loops()[0]).toMatchObject({ state: 'open', kind: 'report' })
    await bench.order(id, 'more')
    await until(() => bench.claude.last.sent.length === 1 && bench.claude.last !== session)
    expect(bench.claude.last.options.resume).toBe(session.sessionId)
    expect((await bench.realm.query('ledger', {})).turns.map((t) => t.number)).toEqual([1, 2])
  })

  it('a unit that was waiting for approval becomes an error that says for what', async () => {
    let bench = await Bench.start()
    const { id, session } = await bench.working()
    session.ask('npm publish')
    await bench.order(id, 'then tag it', 'queue')
    bench = await again(bench)
    expect(bench.loops()).toMatchObject([{
      kind: 'error', weight: 'attention', state: 'open', title: 'Ada was waiting for your approval to run `npm publish` when Hexarch closed',
      detail: expect.stringMatching(/Fix the login page.*1 queued order is kept.*resumes where it was/),
    }])
    expect(bench.unit(id)).toMatchObject({ status: 'dormant', requests: [], queue: [{ text: 'then tag it' }] })
    const closed = (await bench.closedLoops()).find((loop) => loop.kind === 'permission')
    expect(closed!.resolution).toMatchObject({ how: 'resolved', note: 'Hexarch was closed' })
    await bench.order(id, 'carry on')
    expect(bench.loops()).toEqual([])
  })

  it('a unit that was working, or had not started, says so and keeps its orders', async () => {
    let bench = await Bench.start()
    const { id, session } = await bench.working()
    session.tool('make', { status: 'running' })
    bench.codex.onOpen = () => new Promise(() => {})
    const slow = await bench.spawn({ name: 'Curie', engine: 'codex', order: 'Paint it blue' })
    await until(() => bench.unit(slow).status === 'starting')
    bench = await again(bench)
    expect(bench.loops(id)).toMatchObject([{ kind: 'error', title: 'Ada was still working when Hexarch closed' }])
    expect(bench.loops(slow)).toMatchObject([{ kind: 'error', title: 'Curie had not started yet when Hexarch closed: Paint it blue' }])
    expect((await bench.transcript(id)).find((i) => i.type === 'tool')).toMatchObject({ status: 'failed' })
    bench.codex.onOpen = () => {}
    // An empty order means: go on with what you have.
    await bench.order(slow, '')
    await until(() => bench.codex.sessions.at(-1)?.sent.length === 1)
    expect(bench.codex.last.texts).toEqual(['Paint it blue'])
  })

  it('a helper that was still working is not lost silently', async () => {
    let bench = await Bench.start()
    const { id, session } = await bench.working()
    session.emit({ type: 'escort', escort: { id: 'e', name: 'Scout', task: 'long test run', status: 'working', startedAt: 0 } })
    session.finish('Scout goes on.')
    await bench.do({ type: 'loop.close', loopId: bench.loops()[0]!.id })
    bench = await again(bench)
    expect(bench.loops(id)).toMatchObject([{ kind: 'error', title: "Ada's helper Scout was still working when Hexarch closed" }])
  })

  it('no unit is in a terminal, and what was ordered meanwhile is not forgotten', async () => {
    let bench = await Bench.start()
    const { id, session } = await bench.working()
    session.finish('Done.')
    await bench.realm.terminalCommand(id)
    await bench.order(id, 'Paint it blue')
    bench = await again(bench)
    expect(bench.unit(id)).not.toHaveProperty('inTerminal')
    expect(bench.kinds(id)).toContain('error')
    await bench.order(id, '')
    await until(() => bench.claude.last.texts[0] === 'Paint it blue')
  })

  it('a brief that was not sent yet still is', async () => {
    let bench = await Bench.start()
    const { id, session } = await bench.working('Old wish')
    session.finish('ok')
    await bench.do({ type: 'unit.swap', unitId: id, engine: 'codex' })
    bench = await again(bench)
    await bench.order(id, 'go')
    await until(() => bench.codex.last.sent.length === 1)
    expect(bench.codex.last.texts[0]).toContain('Old wish')
  })

  it('changes loops stay while true and close when the changes went away meanwhile', async () => {
    const repo = temporaryRepo()
    let bench = await Bench.start(repo)
    const { session } = await bench.working()
    write(repo, { 'readme.md': 'changed\n' })
    session.finish('Done.')
    const changes = () => bench.realm.snapshot().loops.filter((loop) => loop.kind === 'changes')
    await until(() => changes()[0])
    bench = await again(bench)
    await pause(150)
    expect(changes()).toHaveLength(1)
    const crashed = bench
    write(repo, { 'readme.md': 'hello\n' })
    bench = await again(crashed)
    await until(() => changes().length === 0)
  })
})

it('sleeping loops that fell due while the app was closed are awake at the start', async () => {
  const bench = await Bench.start()
  const { session } = await bench.working()
  session.finish('Done.')
  await bench.do({ type: 'loop.snooze', loopId: bench.loops()[0]!.id, snooze: { until: bench.clock + 60_000 } })
  bench.clock += 30_000
  await bench.restart()
  expect(bench.loops()[0]!.state).toBe('snoozed')
  bench.clock += 40_000
  await bench.restart()
  expect(bench.loops()[0]!.state).toBe('open')
})

it('a sleeping loop wakes on time while running', async () => {
  const bench = await Bench.start()
  const { session } = await bench.working()
  session.finish('Done.')
  await bench.do({ type: 'loop.snooze', loopId: bench.loops()[0]!.id, snooze: { until: bench.clock + 60_000 } })
  bench.realm.tick()
  expect(bench.loops()[0]!.state).toBe('snoozed')
  bench.clock += 60_000
  bench.realm.tick()
  expect(bench.loops()[0]!.state).toBe('open')
  await bench.do({ type: 'loop.snooze', loopId: bench.loops()[0]!.id, snooze: { untilTurn: 8 } })
  await bench.do({ type: 'loop.wake', loopId: bench.loops()[0]!.id })
  expect(bench.loops()[0]!.state).toBe('open')
})

it('starts anew beside a damaged realm.json and tells the user', async () => {
  const bench = new Bench()
  writeFileSync(join(bench.dataDir, 'realm.json'), '{"format":1,"cit')
  await bench.open()
  await pause()
  expect(bench.toasts()[0]).toMatch(/damaged.*realm\.unreadable-/)
  expect(bench.realm.snapshot().cities).toEqual([])
})

it('closes sessions and engines, even stubborn ones, and refuses commands afterwards', async () => {
  const bench = await Bench.start()
  const { session } = await bench.working()
  session.onClose = () => new Promise(() => {})
  bench.codex.dispose = () => new Promise(() => {})
  await bench.realm.close()
  expect(session.closed).toBe(true)
  expect(bench.claude.disposed).toBe(true)
  expect(await bench.fails({ type: 'turn.end' })).toMatch(/closing/)
})

describe('an id the session only gets while it is closed', () => {
  const start = async () => {
    const bench = await Bench.start()
    const { id, session } = await bench.working()
    session.finish('Done.')
    session.onClose = async () => {
      await pause(10)
      session.emit({ type: 'session', sessionId: 'without the rewound part' })
      session.finish('ghost')
    }
    return { bench, id }
  }

  it('is what the terminal and the next session resume', async () => {
    const { bench, id } = await start()
    expect(await bench.realm.terminalCommand(id)).toMatchObject({ args: ['--resume', 'without the rewound part'] })
    expect(JSON.stringify(await bench.transcript(id))).not.toContain('ghost')
  })

  it('survives quitting', async () => {
    const { bench, id } = await start()
    await bench.restart()
    expect(bench.unit(id).tenures).toMatchObject([{ sessionId: 'without the rewound part' }])
  })
})

it('nothing is resumed after rewinding to before the first message', async () => {
  const bench = await Bench.start()
  const { id, session } = await bench.working()
  session.finish('Done.')
  session.onAct = async () => {
    session.sessionId = undefined
    return { rewoundToItemId: session.sent[0]!.id }
  }
  await bench.do({ type: 'unit.act', unitId: id, actionId: 'rewind' })
  await bench.restart()
  await bench.order(id, 'afresh')
  await until(() => bench.claude.sessions.length === 2 && bench.claude.last.sent.length === 1)
  expect(bench.claude.last.options.resume).toBeUndefined()
})
