import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Todo } from '@shared/types'
import { hexDistance } from '@shared/hex'
import type { FakeSession } from './fake-engine'
import { Transcript } from './transcript'
import { Bench, cleanUp, pause, temporaryDir, until } from './test-realm'

afterEach(cleanUp)

const todos = (...status: Todo['status'][]): Todo[] => status.map((s, i) => ({ id: `${i}`, text: `Step ${i + 1}`, status: s }))

describe('loops from requests', () => {
  it('opens for a permission, blocks the turn, and closes when answered', async () => {
    const bench = await Bench.start()
    const { id, session } = await bench.working()
    const requestId = session.ask('npm test')
    const [loop] = bench.loops()
    expect(loop).toMatchObject({ kind: 'permission', weight: 'blocking', title: 'Ada wants to run `npm test`', unitId: id, requestId })
    expect(bench.unit(id).status).toBe('waiting')
    expect(bench.events.filter((e) => e.type === 'loop-opened')).toHaveLength(1)
    expect(await bench.fails({ type: 'turn.end' })).toMatch(/^1 loop still needs you/)
    expect(await bench.fails({ type: 'loop.close', loopId: loop!.id })).toMatch(/needs an answer/)
    expect(await bench.fails({ type: 'unit.respond', unitId: id, requestId, response: { optionId: 'maybe' } })).toMatch(/one of the options/)

    await bench.do({ type: 'unit.respond', unitId: id, requestId, response: { optionId: 'no', message: 'use pnpm' } })
    expect(session.answers).toEqual([{ requestId, response: { optionId: 'no', message: 'use pnpm' } }])
    expect(bench.loops()).toEqual([])
    expect(bench.unit(id).status).toBe('working')
    expect((await bench.closedLoops()).at(-1)!.resolution).toEqual({ how: 'answered', by: 'you', note: 'Deny: use pnpm' })
    expect(JSON.stringify(await bench.transcript(id))).toContain('refused to let it run `npm test`: use pnpm')
    expect(await bench.fails({ type: 'unit.respond', unitId: id, requestId, response: { optionId: 'yes' } })).toMatch(/no longer waiting/)
  })

  it('closes when the engine settles it, even while asleep, and ignores requests settled before they arrive', async () => {
    const bench = await Bench.start()
    const { id, session } = await bench.working()
    const requestId = session.ask('ls')
    await bench.do({ type: 'loop.snooze', loopId: bench.loops()[0]!.id, snooze: { untilTurn: 5 } })
    session.emit({ type: 'request-resolved', requestId })
    expect(bench.loops()).toEqual([])
    expect((await bench.closedLoops())[0]!.resolution).toMatchObject({ how: 'resolved', by: 'agent' })
    session.emit({ type: 'request-resolved', requestId: 'early' })
    session.ask('pwd', 'early')
    expect(bench.loops()).toEqual([])
    expect(bench.unit(id).status).toBe('working')
  })

  it('keeps the request when the engine does not take the answer', async () => {
    const bench = await Bench.start()
    const { id, session } = await bench.working()
    const requestId = session.ask('ls')
    session.onRespond = () => new Promise(() => {})
    const first = bench.realm.execute({ type: 'unit.respond', unitId: id, requestId, response: { optionId: 'yes' } })
    await pause(20)
    expect(await bench.fails({ type: 'unit.respond', unitId: id, requestId, response: { optionId: 'no' } })).toMatch(/on its way/)
    expect(await first).toMatchObject({ ok: false, error: expect.stringContaining('did not take the answer') })
    expect(bench.kinds()).toEqual(['permission'])
    session.onRespond = () => {}
    await bench.do({ type: 'unit.respond', unitId: id, requestId, response: { optionId: 'yes' } })
    expect(bench.loops()).toEqual([])
  })

  it('says so when the engine let go of the request and then failed at what the answer asked for', async () => {
    const bench = await Bench.start()
    const { id, session } = await bench.working()
    await bench.order(id, 'then deploy', 'queue')
    const requestId = session.ask('npm publish')
    session.onRespond = (settled) => {
      session.emit({ type: 'request-resolved', requestId: settled })
      throw new Error('stream disconnected')
    }
    expect(await bench.fails({ type: 'unit.respond', unitId: id, requestId, response: { optionId: 'yes', message: 'but only as beta' } })).toBe('stream disconnected')
    const lost = {
      kind: 'error', title: 'Ada did not get your answer: stream disconnected',
      detail: 'It was waiting for your approval to run `npm publish`. You answered: "Allow: but only as beta". Tell it with your next order.',
    }
    expect(bench.loops()).toMatchObject([lost])
    expect(JSON.stringify(await bench.transcript(id))).toContain('but only as beta')
    session.finish('Published.')
    await pause()
    expect(bench.loops()).toMatchObject([lost, { kind: 'report' }])
    expect(session.sent).toHaveLength(1)
  })

  it('keeps quiet when the turn ended before the answer arrived', async () => {
    const bench = await Bench.start()
    const { id, session } = await bench.working()
    const requestId = session.ask('ls')
    session.onRespond = () => {
      session.finish('Never mind.')
      throw new Error('no such request')
    }
    await bench.do({ type: 'unit.respond', unitId: id, requestId, response: { optionId: 'yes' } })
    expect(bench.kinds()).toEqual(['report'])
  })

  it('words questions, plans, forms and requests of helpers', async () => {
    const bench = await Bench.start()
    const { session } = await bench.working()
    const base = { createdAt: 0 }
    session.emit({ type: 'escort', escort: { id: 'e', name: 'Scout', task: 't', status: 'working', startedAt: 0 } })
    session.emit({ type: 'request', request: { ...base, id: '1', kind: 'question', title: 'Database', questions: [
      { id: 'q', text: 'Which database?', multiSelect: false, options: [{ label: 'Postgres' }, { label: 'SQLite' }], allowText: true },
    ] } })
    session.emit({ type: 'request', request: { ...base, id: '2', kind: 'plan', title: 'Plan', plan: '# Plan: Move to Postgres\n\n1. Dump', options: [] } })
    session.emit({ type: 'request', request: { ...base, id: '3', kind: 'form', title: 'Sign in to Linear', message: 'Open the page.', url: 'https://x.y' } })
    session.emit({ type: 'request', request: { ...base, id: '4', escortId: 'e', kind: 'permission', title: 'Edit', options: [], tool: {
      name: 'Edit', kind: 'edit', diffs: [{ path: 'a.ts', patch: '', status: 'modified', insertions: 2, deletions: 1 }],
    } } })
    expect(bench.loops().map((l) => [l.title, l.detail])).toEqual([
      ['Ada asks: Which database?', 'Choices: Postgres, SQLite. Or answer in your own words.'],
      ['Ada has a plan ready: Move to Postgres', 'Plan: Move to Postgres. Dump.'],
      ['Ada needs your input: Sign in to Linear', 'Open the page. Opens https://x.y'],
      ["Ada's helper Scout wants to edit a.ts", '2 lines added, 1 removed.'],
    ])
  })
})

describe('loops from endings', () => {
  it.each([
    ['report', 'Added the button. All tests pass.', 'Ada finished: Fix the login page'],
    ['reply', 'Both work. Should I use the modal or the page?', 'Ada asks: Should I use the modal or the page?'],
  ])('%s', async (kind, text, title) => {
    const bench = await Bench.start()
    const { id, session } = await bench.working()
    session.finish(text)
    expect(bench.loops()).toMatchObject([{ kind, weight: 'attention', title, detail: text }])
    expect(bench.unit(id)).toMatchObject({ status: 'idle', activity: '' })
    expect((await bench.transcript(id)).map((item) => item.type)).toEqual(['user', 'assistant', 'turn-end'])
  })

  it('unfinished when steps are open, and not again once the user let them go', async () => {
    const bench = await Bench.start()
    const { id, session } = await bench.working()
    session.emit({ type: 'todos', todos: todos('done', 'active', 'pending') })
    session.finish('Paused here.')
    expect(bench.loops()).toMatchObject([{ kind: 'unfinished', title: 'Ada stopped with 2 of 3 steps open', detail: expect.stringContaining('Next: Step 2, Step 3.') }])
    await bench.do({ type: 'loop.close', loopId: bench.loops()[0]!.id })
    await bench.order(id, 'Now something else')
    await until(() => session.running)
    session.finish('Did it.')
    expect(bench.kinds()).toEqual(['report'])
  })

  it('error on failure, with the queue held back until the next order', async () => {
    const bench = await Bench.start()
    const { id, session } = await bench.working()
    await bench.order(id, 'then deploy', 'queue')
    session.end('error', 'Usage limit reached')
    expect(bench.loops()).toMatchObject([{ kind: 'error', title: 'Ada hit an error: Usage limit reached', detail: expect.stringContaining('1 order is still queued') }])
    await pause()
    expect(session.sent).toHaveLength(1)
    await bench.order(id, 'try again')
    await until(() => session.sent.length === 2 && session.running)
    expect(bench.loops()).toEqual([])
    session.finish('ok')
    await until(() => session.sent.length === 3)
    expect(session.texts).toEqual(['Fix the login page', 'try again', 'then deploy'])
  })

  it.each([
    ['a question', 'reply', (session: FakeSession) => session.finish('I can drop the table or migrate it. Which one do you want?')],
    ['a turn that was cut off', 'unfinished', (session: FakeSession) => session.end('interrupted')],
  ])('%s comes before the queue', async (_, kind, end) => {
    const bench = await Bench.start()
    const { id, session } = await bench.working()
    await bench.order(id, 'then deploy', 'queue')
    end(session)
    await pause()
    expect(session.sent).toHaveLength(1)
    expect(bench.loops()).toMatchObject([{ kind, detail: expect.stringContaining('1 order is still queued and will follow your next one.') }])
    expect(bench.unit(id).queue).toHaveLength(1)
    // A turn the agent starts by itself does not settle it.
    session.start()
    session.finish('The background job finished.')
    await pause()
    expect(session.sent).toHaveLength(1)
    await bench.order(id, 'migrate')
    await until(() => session.sent.length === 2 && session.running)
    session.finish('ok')
    await until(() => session.sent.length === 3)
    expect(session.texts.slice(1)).toEqual(['migrate', 'then deploy'])
  })

  it.each([
    ['an empty order', (bench: Bench, id: string) => bench.order(id, '')],
    ['the end of the turn', (bench: Bench) => bench.do({ type: 'turn.end' })],
  ])('an interrupted unit keeps its queue until %s', async (_, release) => {
    const bench = await Bench.start()
    const { id, session } = await bench.working()
    await bench.order(id, 'then deploy', 'queue')
    await bench.do({ type: 'unit.interrupt', unitId: id })
    await pause()
    expect(session.sent).toHaveLength(1)
    expect(bench.unit(id)).toMatchObject({ status: 'idle', queue: [{ text: 'then deploy' }] })
    await release(bench, id)
    await until(() => session.sent.length === 2)
  })

  it('none when the user interrupts, also when the engine reports that as an error or stays silent', async () => {
    const bench = await Bench.start()
    const { id, session } = await bench.working()
    await bench.do({ type: 'unit.interrupt', unitId: id })
    session.onInterrupt = () => session.end('error', 'aborted')
    await bench.order(id, 'again')
    await until(() => session.running)
    await bench.do({ type: 'unit.interrupt', unitId: id })
    session.onInterrupt = () => {}
    await bench.order(id, 'once more')
    await until(() => session.running)
    await bench.do({ type: 'unit.interrupt', unitId: id })
    expect(bench.loops()).toEqual([])
    expect(bench.unit(id).status).toBe('idle')
    expect(session.closed).toBe(false)
  })

  it('unfinished when a turn is cut off by something other than the user', async () => {
    const bench = await Bench.start()
    const { session } = await bench.working()
    session.end('interrupted')
    expect(bench.loops()).toMatchObject([{ kind: 'unfinished', title: 'Ada was cut off before finishing: Fix the login page' }])
  })

  it('lets go of a session that will not stop, and resumes it later', async () => {
    const bench = await Bench.start()
    const { id, session } = await bench.working()
    session.onInterrupt = () => new Promise(() => {})
    await bench.do({ type: 'unit.interrupt', unitId: id })
    expect(session.closed).toBe(true)
    expect(bench.unit(id).status).toBe('dormant')
    expect(bench.loops()).toEqual([])
    await bench.order(id, 'go on')
    await until(() => bench.claude.sessions.length === 2)
    expect(bench.claude.last.options.resume).toBe(session.sessionId)
  })

  it('new orders settle what the last turn left, by you', async () => {
    const bench = await Bench.start()
    const { id, session } = await bench.working()
    session.finish('Done.')
    await bench.order(id, 'thanks, now lint')
    expect(bench.loops()).toEqual([])
    expect((await bench.closedLoops())[0]!.resolution).toEqual({ how: 'ordered', by: 'you' })
  })

  it('an unanswered question outlives a turn the agent started by itself', async () => {
    const bench = await Bench.start()
    const { session } = await bench.working()
    session.finish('Shall I deploy?')
    session.start()
    session.finish('The background job finished.')
    expect(bench.kinds()).toEqual(['reply', 'report'])
    session.start()
    session.finish('Another one finished.')
    expect(bench.loops().map((l) => l.detail)).toEqual(['Shall I deploy?', 'Another one finished.'])
  })
})

describe('crashes', () => {
  it('a session that dies mid-turn opens an error, answers nothing, and resumes', async () => {
    const bench = await Bench.start()
    const { id, session } = await bench.working()
    session.emit({ type: 'activity', text: 'Running npm test' })
    session.tool('npm test', { status: 'running' })
    session.ask('rm x')
    session.emit({ type: 'closed', error: undefined })
    expect(bench.loops()).toMatchObject([{ kind: 'error', title: expect.stringContaining('Claude Code quit unexpectedly while: Running npm test') }])
    expect(bench.unit(id)).toMatchObject({ status: 'failed', requests: [] })
    expect((await bench.transcript(id)).find((item) => item.type === 'tool')).toMatchObject({ status: 'failed' })
    session.finish('ghost')
    session.ask('ghost')
    expect(bench.kinds()).toEqual(['error'])
    await bench.order(id, 'go on')
    await until(() => bench.claude.sessions.length === 2)
    expect(bench.claude.last.options.resume).toBe(session.sessionId)
  })

  it('dying while idle is quiet when clean and a loop when not', async () => {
    const bench = await Bench.start()
    const { id, session } = await bench.working()
    session.finish('Done.')
    session.emit({ type: 'closed' })
    expect(bench.kinds()).toEqual(['report'])
    expect(bench.unit(id).status).toBe('dormant')
    await bench.order(id, 'more')
    const next = await until(() => bench.claude.sessions[1])
    await until(() => next.running)
    next.finish('Done.')
    next.emit({ type: 'closed', error: 'Signed out' })
    expect(bench.kinds()).toEqual(['error', 'report'])
  })

  it.each([
    ['rejects', () => Promise.reject(new Error('not signed in'))],
    ['throws nonsense', () => { throw undefined }],
    ['never settles', () => new Promise<void>(() => {})],
  ])('an engine whose open() %s keeps the orders and says so', async (_, onOpen) => {
    const bench = await Bench.start()
    bench.claude.onOpen = onOpen
    const id = await bench.spawn({ order: 'first' })
    await bench.order(id, 'second')
    const loop = await until(() => bench.loops()[0])
    expect(loop).toMatchObject({ kind: 'error', title: expect.stringMatching(/^Ada could not start Claude Code/) })
    expect(bench.unit(id)).toMatchObject({ status: 'failed', queue: [{ text: 'first' }, { text: 'second' }] })
    bench.claude.onOpen = () => {}
    await bench.order(id, 'third')
    await until(() => bench.claude.last.sent.length === 3)
    expect(bench.claude.last.texts).toEqual(['first', 'second', 'third'])
    expect((await bench.transcript(id)).filter((i) => i.type === 'user')).toHaveLength(3)
  })

  it('a session that opens after the realm gave up on it is closed', async () => {
    const bench = await Bench.start()
    let open = (): void => {}
    bench.claude.onOpen = () => new Promise((resolve) => (open = resolve))
    await bench.spawn({ order: 'first' })
    await until(() => bench.loops()[0])
    open()
    await until(() => bench.claude.last.closed)
  })

  it('settings changed during the start reach the session before any order does, or it does not run', async () => {
    const bench = await Bench.start()
    let open = (): void => {}
    let refuse = true
    bench.claude.onOpen = (s) => {
      if (refuse) s.configure = () => Promise.reject(new Error('unknown mode'))
      return new Promise((resolve) => (open = resolve))
    }
    const id = await bench.spawn({ order: 'clean up', config: { stance: 'full' } })
    const start = async (n: number, stance: 'ask' | 'edits') => {
      const session = await until(() => bench.claude.sessions[n])
      await bench.do({ type: 'unit.configure', unitId: id, patch: { stance } })
      open()
      return session
    }
    const first = await start(0, 'ask')
    expect(await until(() => bench.loops()[0])).toMatchObject({ kind: 'error', title: 'Ada could not start Claude Code: unknown mode' })
    await until(() => first.closed)
    expect(first.sent).toEqual([])
    expect(bench.unit(id)).toMatchObject({ status: 'failed', config: { stance: 'ask' }, queue: [{ text: 'clean up' }] })

    refuse = false
    await bench.order(id, '')
    const second = await start(1, 'edits')
    await until(() => second.sent.length === 1)
    expect(second.options.config.stance).toBe('ask')
    expect(second.configured).toMatchObject([{ stance: 'edits' }])
  })

  it('quitting while opening counts as failing to start', async () => {
    const bench = await Bench.start()
    bench.claude.onOpen = (session) => {
      session.emit({ type: 'closed', error: 'bad config' })
      return new Promise(() => {})
    }
    await bench.spawn({ order: 'first' })
    expect((await until(() => bench.loops()[0])).title).toBe('Ada could not start Claude Code: bad config')
    bench.claude.onOpen = (session) => session.emit({ type: 'closed', error: 'bad again' })
    await bench.order(bench.realm.snapshot().units[0]!.id, 'x')
    expect((await until(() => bench.loops()[0])).title).toContain('bad again')
  })

  it('one bad engine leaves the other units alone', async () => {
    const bench = await Bench.start()
    bench.claude.onOpen = () => new Promise(() => {})
    await bench.spawn({ order: 'x' })
    const { session } = await bench.working('y', { name: 'Curie', engine: 'codex' })
    session.emit({ type: 'transcript', op: null } as never)
    session.emit(null as never)
    session.finish('Done.')
    expect(bench.kinds()).toContain('report')
  })
})

describe('orders on their way', () => {
  it('given while the session starts arrive in order, queued ones in turns of their own', async () => {
    const bench = await Bench.start()
    let open = (): void => {}
    bench.claude.onOpen = () => new Promise((resolve) => (open = resolve))
    const id = await bench.spawn()
    expect(bench.unit(id).status).toBe('dormant')
    await Promise.all([bench.order(id, 'a'), bench.order(id, 'b'), bench.order(id, 'q', 'queue'), bench.order(id, 'c')])
    expect(bench.unit(id)).toMatchObject({ status: 'starting', activity: 'Starting Claude Code', queue: [{ text: 'q' }] })
    const session = await until(() => bench.claude.sessions[0])
    open()
    await until(() => session.sent.length === 3)
    expect(session.texts).toEqual(['a', 'b', 'c'])
    session.finish('Done with those.')
    await until(() => session.sent.length === 4)
    expect(session.texts.at(-1)).toBe('q')
    expect(bench.loops()).toEqual([])
    expect((await bench.transcript(id)).filter((i) => i.type === 'user').map((i) => (i as { via: string }).via)).toEqual(['text', 'text', 'text', 'queue'])
    session.finish('All done.')
    expect(bench.kinds()).toEqual(['report'])
    expect(new Set(session.sent.map((s) => s.id)).size).toBe(4)
  })

  it('a steer that comes too late opens the next turn, without a report in between', async () => {
    const bench = await Bench.start()
    const { id, session } = await bench.working()
    // The turn ends while the steer is under way, and the engine then refuses it.
    bench.claude.onSend = async (s) => {
      if (s.sent.length === 2) {
        s.finish('Done.')
        await pause(10)
        throw new Error('no active turn')
      }
      s.start()
    }
    await bench.order(id, 'one more thing')
    await until(() => session.sent.length === 3)
    expect(session.texts).toEqual(['Fix the login page', 'one more thing', 'one more thing'])
    expect(bench.kinds()).toEqual([])
    expect(bench.events.some((e) => e.type === 'loop-opened')).toBe(false)
    session.finish('Both done.')
    expect(bench.kinds()).toEqual(['report'])
  })

  it('a steer the engine keeps for a turn of its own opens no report either', async () => {
    const bench = await Bench.start()
    const { id, session } = await bench.working()
    bench.claude.onSend = async (s) => {
      s.finish('Done.')
      await pause(5)
      setTimeout(() => s.start(), 5)
    }
    await bench.order(id, 'one more thing')
    await until(() => session.running)
    expect(bench.loops()).toEqual([])
    expect(bench.unit(id).status).toBe('working')
  })

  it('a steer that made it into the ending turn still gets its report', async () => {
    const bench = await Bench.start()
    const { id, session } = await bench.working()
    bench.claude.onSend = async (s) => {
      s.finish('Done with both.')
      await pause(5)
    }
    await bench.order(id, 'one more thing')
    expect((await until(() => bench.loops()[0])).detail).toBe('Done with both.')
    expect(session.sent).toHaveLength(2)
    expect(bench.unit(id).status).toBe('idle')
  })

  it('a steer the engine cannot take now waits for the end of the turn', async () => {
    const bench = await Bench.start()
    const { id, session } = await bench.working()
    bench.claude.onSend = () => { throw new Error('busy') }
    await bench.order(id, 'b')
    await until(() => bench.unit(id).queue.length === 1)
    expect(bench.toasts()[0]).toContain('follows when this turn is over')
    bench.claude.onSend = (s) => s.start()
    session.finish('ok')
    await until(() => session.running)
    expect(session.texts).toEqual(['Fix the login page', 'b', 'b'])
  })

  it('an engine that runs a whole turn inside send() is reported once', async () => {
    const bench = await Bench.start()
    bench.claude.onSend = (s) => { s.start(); s.finish('Quick.') }
    const id = await bench.spawn({ order: 'x' })
    await until(() => bench.loops()[0])
    await pause(100)
    expect(bench.kinds()).toEqual(['report'])
    expect(bench.unit(id).status).toBe('idle')
    expect((await bench.closedLoops())).toEqual([])
  })

  it('an order to a unit waiting for an answer is kept back, and never counts as the answer', async () => {
    const bench = await Bench.start()
    const { id, session } = await bench.working()
    const requestId = session.ask('npm publish')
    await bench.order(id, 'yes, go ahead')
    await pause()
    expect(session.sent).toHaveLength(1)
    expect(session.answers).toEqual([])
    expect(bench.kinds()).toEqual(['permission'])
    await bench.do({ type: 'unit.respond', unitId: id, requestId, response: { optionId: 'yes' } })
    await until(() => session.sent.length === 2)
  })

  it('interrupting a start calls its orders off', async () => {
    const bench = await Bench.start()
    bench.claude.onOpen = () => new Promise(() => {})
    const id = await bench.spawn({ order: 'x' })
    await until(() => bench.claude.sessions.length === 1)
    await bench.do({ type: 'unit.interrupt', unitId: id })
    expect(bench.unit(id)).toMatchObject({ status: 'dormant', queue: [] })
    expect(bench.loops()).toEqual([])
  })

  it('can be taken back while queued', async () => {
    const bench = await Bench.start()
    const { id } = await bench.working()
    await bench.order(id, 'later', 'queue')
    const orderId = bench.unit(id).queue[0]!.id
    await bench.do({ type: 'unit.unqueue', unitId: id, orderId })
    expect(await bench.fails({ type: 'unit.unqueue', unitId: id, orderId })).toMatch(/already received/)
    expect(await bench.fails({ type: 'unit.order', unitId: id, text: '  ', via: 'text' })).toMatch(/nothing in that order/)
  })
})

describe('stalls', () => {
  it('opens after silence, says what it was doing, and closes on activity', async () => {
    const bench = await Bench.start()
    const { id, session } = await bench.working()
    session.tool('npm run build', { status: 'running', at: bench.clock })
    bench.clock += 9 * 60_000
    bench.realm.tick()
    expect(bench.loops()).toEqual([])
    bench.clock += 3 * 60_000
    bench.realm.tick()
    expect(bench.loops()).toMatchObject([{ kind: 'stalled', title: 'Ada has been quiet for 12 minutes', detail: expect.stringContaining('still running `npm run build`, started 12 minutes ago') }])
    bench.clock += 60_000
    bench.realm.tick()
    expect(bench.loops()).toMatchObject([{ title: 'Ada has been quiet for 13 minutes' }])
    session.emit({ type: 'activity', text: 'Thinking' })
    expect(bench.loops()).toEqual([])
    expect((await bench.closedLoops())[0]!.resolution).toMatchObject({ how: 'resolved', by: 'agent' })

    bench.clock += 11 * 60_000
    bench.realm.tick()
    await bench.do({ type: 'loop.close', loopId: bench.loops()[0]!.id })
    bench.realm.tick()
    expect(bench.loops()).toEqual([])
    bench.clock += 11 * 60_000
    bench.realm.tick()
    expect(bench.kinds()).toEqual(['stalled'])
    await bench.order(id, 'are you there?')
    expect(bench.loops()).toEqual([])
  })

  it('does not count waiting for the user as silence', async () => {
    const bench = await Bench.start()
    const { session } = await bench.working()
    session.ask('ls')
    bench.clock += 60 * 60_000
    bench.realm.tick()
    expect(bench.kinds()).toEqual(['permission'])
  })
})

describe('turns', () => {
  it('end only when nothing needs the user, unless forced', async () => {
    const bench = await Bench.start()
    const { session } = await bench.working()
    session.finish('Done.')
    const other = await bench.working('y', { name: 'Curie' })
    other.session.ask('ls')
    expect(await bench.fails({ type: 'turn.end' })).toMatch(/^2 loops still need you, first: Curie wants to run/)
    await bench.do({ type: 'turn.end', force: true })
    expect(bench.realm.snapshot().turn).toMatchObject({ number: 2, loopsOpened: 0, ordersGiven: 0 })
    const { turns } = await bench.realm.query('ledger', {})
    expect(turns).toMatchObject([{ number: 1, carriedOver: 2, loopsOpened: 2, ordersGiven: 2, endedAt: expect.any(Number) }, { number: 2 }])
  })

  it('snoozed loops let it end and come back in their turn', async () => {
    const bench = await Bench.start()
    const { session } = await bench.working()
    session.finish('Done.')
    const loopId = bench.loops()[0]!.id
    expect(await bench.fails({ type: 'loop.snooze', loopId, snooze: { untilTurn: 1 } })).toMatch(/already passed/)
    await bench.do({ type: 'loop.snooze', loopId, snooze: { untilTurn: 3 } })
    await bench.do({ type: 'turn.end' })
    expect(bench.loops()[0]!.state).toBe('snoozed')
    await bench.do({ type: 'turn.end' })
    expect(bench.loops()[0]!.state).toBe('open')
    expect(bench.events.filter((e) => e.type === 'loop-opened')).toHaveLength(2)
    expect(await bench.fails({ type: 'turn.end' })).toMatch(/1 loop/)
  })

  it('give the backlog, oldest first, to idle units with nothing open, and spawn nobody', async () => {
    const bench = await Bench.start()
    for (const text of ['one', 'two', 'three', 'four']) await bench.do({ type: 'backlog.add', cityId: bench.cityId, text })
    const idle = await bench.spawn({ name: 'Ada' })
    const alsoIdle = await bench.spawn({ name: 'Curie' })
    const busy = await bench.working('x', { name: 'Darwin' })
    const asking = await bench.working('x', { name: 'Kepler' })
    asking.session.finish('Which one do you want?')
    await bench.do({ type: 'loop.snooze', loopId: bench.loops(asking.id)[0]!.id, snooze: { untilTurn: 9 } })
    await bench.do({ type: 'turn.end' })
    await until(() => bench.unit(idle).status === 'working' && bench.unit(alsoIdle).status === 'working')
    expect(bench.unit(idle).objective).toBe('one')
    expect(bench.unit(alsoIdle).objective).toBe('two')
    expect(bench.unit(busy.id).queue).toEqual([])
    expect(bench.kinds(asking.id)).toEqual(['reply'])
    const { cities, units, turn } = bench.realm.snapshot()
    expect(cities[0]!.backlog.map((o) => o.text)).toEqual(['three', 'four'])
    expect(units).toHaveLength(4)
    expect(turn.ordersGiven).toBe(2)
    await bench.do({ type: 'backlog.assign', cityId: bench.cityId, orderId: cities[0]!.backlog[1]!.id, unitId: busy.id })
    expect(bench.unit(busy.id).queue).toMatchObject([{ text: 'four' }])
    await bench.do({ type: 'backlog.remove', cityId: bench.cityId, orderId: cities[0]!.backlog[0]!.id })
    expect(bench.realm.snapshot().cities[0]!.backlog).toEqual([])
  })

  it('also send a queue that was held back and then let go', async () => {
    const bench = await Bench.start()
    const { id, session } = await bench.working()
    await bench.order(id, 'held', 'queue')
    session.end('error', 'boom')
    await bench.do({ type: 'loop.close', loopId: bench.loops()[0]!.id })
    expect(bench.unit(id)).toMatchObject({ status: 'idle', queue: [{ text: 'held' }] })
    await bench.do({ type: 'turn.end' })
    await until(() => session.sent.length === 2)
  })
})

describe('cities and units', () => {
  it('founds a directory once, and only a directory', async () => {
    const bench = await Bench.start()
    expect((await bench.do({ type: 'city.found', path: `${bench.path}/.` })).cityId).toBe(bench.cityId)
    expect(await bench.fails({ type: 'city.found', path: join(bench.path, 'nope') })).toMatch(/no directory/)
    writeFileSync(join(bench.path, 'file'), '')
    expect(await bench.fails({ type: 'city.found', path: join(bench.path, 'file') })).toMatch(/no directory/)
    const second = temporaryDir()
    await bench.do({ type: 'city.found', path: second, name: 'Second' })
    const [a, b] = bench.realm.snapshot().cities
    expect(hexDistance(a!.hex, b!.hex)).toBeGreaterThanOrEqual(7)
    expect(a!.color).not.toBe(b!.color)
    expect(a!.git).toBeUndefined()
  })

  it('names and places units apart, also when spawned at the same moment', async () => {
    const bench = await Bench.start()
    await Promise.all(Array.from({ length: 12 }, () => bench.do({ type: 'unit.spawn', cityId: bench.cityId })))
    const { units, cities } = bench.realm.snapshot()
    expect(new Set(units.map((u) => u.name)).size).toBe(12)
    const places = [...units.map((u) => u.hex), cities[0]!.hex].map((h) => `${h.q},${h.r}`)
    expect(new Set(places).size).toBe(13)
    expect(units.every((u) => hexDistance(u.hex, cities[0]!.hex) <= 2)).toBe(true)
    expect(bench.claude.sessions).toEqual([])
  })

  it('renames, moves and refuses what is taken', async () => {
    const bench = await Bench.start()
    const { id, session } = await bench.working()
    const curie = await bench.spawn({ name: 'Curie' })
    session.ask('ls')
    expect(await bench.fails({ type: 'unit.rename', unitId: id, name: 'curie' })).toMatch(/already is a unit/)
    expect(await bench.fails({ type: 'unit.spawn', cityId: bench.cityId, name: 'ADA' })).toMatch(/already is a unit/)
    await bench.do({ type: 'unit.rename', unitId: id, name: 'Tesla' })
    expect(bench.loops()[0]!.title).toBe('Tesla wants to run `ls`')
    expect(await bench.fails({ type: 'unit.move', unitId: id, hex: bench.unit(curie).hex })).toMatch(/taken/)
    await bench.do({ type: 'unit.move', unitId: id, hex: { q: 30, r: 2 } })
    expect(bench.unit(id).hex).toEqual({ q: 30, r: 2 })
  })

  it('disbands: closes the session and everything it left open', async () => {
    const bench = await Bench.start()
    const { id, session } = await bench.working()
    session.ask('ls')
    await bench.do({ type: 'unit.disband', unitId: id })
    session.finish('ghost')
    expect(session.closed).toBe(true)
    expect(bench.realm.snapshot()).toMatchObject({ units: [], loops: [] })
    expect(await bench.fails({ type: 'unit.interrupt', unitId: id })).toMatch(/no longer exists/)
  })

  it('removing a city closes its units and leaves the files', async () => {
    const bench = await Bench.start()
    const { session } = await bench.working()
    session.finish('Done?')
    await bench.do({ type: 'city.remove', cityId: bench.cityId })
    expect(session.closed).toBe(true)
    expect(bench.realm.snapshot()).toMatchObject({ units: [], loops: [], cities: [] })
  })

  it('a missing directory is shown, and orders there fail with the reason', async () => {
    const path = join(temporaryDir(), 'gone')
    mkdirSync(path)
    const bench = await Bench.start(path)
    rmSync(path, { recursive: true })
    await bench.do({ type: 'city.refresh', cityId: bench.cityId })
    expect(bench.realm.snapshot().cities[0]!.missing).toBe(true)
    await bench.spawn({ order: 'x' })
    expect((await until(() => bench.loops()[0])).title).toContain('is gone')
  })

  it('configures live and sleeping units, and takes over changes made by the engine', async () => {
    const bench = await Bench.start()
    const asleep = await bench.spawn({ name: 'Curie', config: { model: 'big' } })
    await bench.do({ type: 'unit.configure', unitId: asleep, patch: { stance: 'plan', model: undefined } })
    expect(bench.unit(asleep).config).toEqual({ stance: 'plan', model: undefined })
    const { id, session } = await bench.working()
    await bench.do({ type: 'unit.configure', unitId: id, patch: { stance: 'edits' } })
    expect(session.configured).toEqual([{ stance: 'edits' }])
    session.emit({ type: 'config', patch: { stance: 'auto' } })
    expect(bench.unit(id).config.stance).toBe('auto')
    session.configure = () => Promise.reject(new Error('no such model'))
    expect(await bench.fails({ type: 'unit.configure', unitId: id, patch: { model: 'x' } })).toBe('no such model')
    expect(bench.unit(id).config.model).toBeUndefined()
  })

  it('adopts a past session with its history and without a loop, once', async () => {
    const bench = await Bench.start()
    bench.claude.past = [{ engine: 'claude', sessionId: 's1', title: 'Old', updatedAt: 5 }, { engine: 'claude', sessionId: 's2', title: 'Older', updatedAt: 1 }]
    bench.claude.history = [
      { id: 'h1', at: 1, type: 'user', text: 'Make it blue', via: 'history' },
      { id: 'h2', at: 2, type: 'assistant', text: 'Should it be dark blue?' },
    ]
    bench.codex.listSessions = () => Promise.reject(new Error('no codex'))
    const id = await bench.spawn({ resumeSessionId: 's1' })
    expect(bench.loops()).toEqual([])
    expect(await bench.transcript(id)).toEqual(bench.claude.history)
    expect(bench.unit(id).objective).toBe('Make it blue')
    expect(await bench.realm.query('pastSessions', { cityId: bench.cityId })).toMatchObject([{ sessionId: 's1', unitId: id }, { sessionId: 's2' }])
    expect(await bench.fails({ type: 'unit.spawn', cityId: bench.cityId, resumeSessionId: 's1' })).toBe('Ada already holds that session.')
    await bench.order(id, 'yes')
    await until(() => bench.claude.last.sent.length === 1)
    expect(bench.claude.last.options.resume).toBe('s1')
  })

  it('runs actions: forks become units, rewinding cuts the transcript', async () => {
    const bench = await Bench.start()
    const { id, session } = await bench.working('first')
    session.finish('one')
    await bench.order(id, 'second')
    await until(() => session.running)
    session.actions = [{ id: 'fork', label: 'Fork', description: '', icon: 'fork', needsIdle: true }]
    expect(await bench.fails({ type: 'unit.act', unitId: id, actionId: 'fork' })).toBe('Fork has to wait until Ada is done.')
    session.finish('Which?')
    session.onAct = async (actionId) => (actionId === 'fork' ? { forkedSessionId: 'f1', message: 'Forked' } : { rewoundToItemId: session.sent[1]!.id })
    const fork = await bench.do({ type: 'unit.act', unitId: id, actionId: 'fork' })
    expect(fork.action).toEqual({ message: 'Forked' })
    expect(bench.unit(fork.unitId!)).toMatchObject({ engine: 'claude', tenures: [{ sessionId: 'f1' }] })
    await bench.do({ type: 'unit.act', unitId: id, actionId: 'rewind' })
    expect((await bench.transcript(id)).map((i) => i.type)).toEqual(['user', 'assistant', 'turn-end'])
    expect(bench.loops(id)).toEqual([])
  })

  it('hands an idle session to the terminal and takes it back with the next order', async () => {
    const bench = await Bench.start()
    const { id, session } = await bench.working()
    await expect(bench.realm.terminalCommand(id)).rejects.toThrow('Ada is busy')
    session.finish('Done.')
    expect(await bench.realm.terminalCommand(id)).toEqual({ file: 'claude', args: ['--resume', session.sessionId], env: {}, cwd: bench.path })
    expect(session.closed).toBe(true)
    bench.realm.terminalClosed(id)
    expect(bench.unit(id).inTerminal).toBeUndefined()
    await bench.order(id, 'more')
    await until(() => bench.claude.sessions.length === 2)
  })

  it('leaves the session to its terminal until that has closed, then sends what was ordered meanwhile', async () => {
    const bench = await Bench.start()
    const { id, session } = await bench.working()
    session.finish('Done.')
    await bench.do({ type: 'loop.close', loopId: bench.loops()[0]!.id })
    await bench.do({ type: 'backlog.add', cityId: bench.cityId, text: 'backlog job' })
    await bench.realm.terminalCommand(id)
    await bench.do({ type: 'turn.end' })
    expect(bench.realm.snapshot().cities[0]!.backlog).toHaveLength(1)
    const refused = [
      { type: 'unit.act', unitId: id, actionId: 'compact' }, { type: 'unit.swap', unitId: id, engine: 'codex' }, { type: 'unit.order', unitId: id, text: '', via: 'text' },
    ]
    await bench.order(id, 'one')
    for (const command of refused) expect(await bench.fails(command)).toBe('Ada is open in its own terminal. Close that first.')
    await expect(bench.realm.terminalCommand(id)).rejects.toThrow('open in its own terminal')
    await bench.order(id, 'two', 'queue')
    await pause()
    expect(bench.unit(id)).toMatchObject({ inTerminal: true, status: 'dormant', queue: [{ text: 'one' }, { text: 'two' }] })
    expect(bench.claude.sessions).toHaveLength(1)

    bench.realm.terminalClosed(id)
    await until(() => bench.claude.sessions.length === 2 && bench.claude.last.sent.length === 1)
    await pause()
    expect(bench.claude.last.texts).toEqual(['one'])
    bench.claude.last.finish('ok')
    await until(() => bench.claude.last.sent.length === 2)
    expect(bench.claude.last.texts).toEqual(['one', 'two'])
  })

  it('opens the terminal again as soon as the last one is gone, and frees the unit when it cannot be opened', async () => {
    const bench = await Bench.start()
    const { id, session } = await bench.working()
    await bench.order(id, 'held', 'queue')
    session.finish('Which one?')
    await bench.realm.terminalCommand(id)
    const again = bench.realm.terminalCommand(id)
    await pause(20)
    bench.realm.terminalClosed(id)
    expect(await again).toMatchObject({ file: 'claude' })
    expect(bench.unit(id).inTerminal).toBe(true)
    bench.realm.terminalClosed(id)
    bench.claude.terminalCommand = () => Promise.reject(new Error('not found'))
    await expect(bench.realm.terminalCommand(id)).rejects.toThrow('not found')
    expect(bench.unit(id).inTerminal).toBeUndefined()
    await pause()
    // None of this was an answer to the question.
    expect(bench.unit(id).queue).toMatchObject([{ text: 'held' }])
    expect(bench.kinds()).toEqual(['reply'])
  })

  it('does not stop a helper to open the terminal', async () => {
    const bench = await Bench.start()
    const { id, session } = await bench.working()
    session.emit({ type: 'escort', escort: { id: 'e', name: 'Scout', task: 't', status: 'working', startedAt: 0 } })
    session.finish('Scout goes on.')
    await expect(bench.realm.terminalCommand(id)).rejects.toThrow("Ada's helper Scout is still working")
    expect(session.closed).toBe(false)
  })

  it('refuses engines that are not installed, but looks again first', async () => {
    const bench = await Bench.start()
    bench.codex.status = { ...bench.codex.status, installed: false, problem: 'codex was not found.', fix: 'npm i -g @openai/codex' }
    await bench.do({ type: 'engines.probe' })
    expect(await bench.fails({ type: 'unit.spawn', cityId: bench.cityId, engine: 'codex' })).toBe('Codex cannot be used: codex was not found. Try: npm i -g @openai/codex')
    bench.codex.status = { ...bench.codex.status, installed: true }
    await bench.spawn({ engine: 'codex' })
    expect(await bench.fails({ type: 'unit.spawn', cityId: bench.cityId, engine: 'sim' })).toMatch(/not available/)
  })
})

describe('commands and events', () => {
  it('never throws, whatever it is given', async () => {
    const bench = await Bench.start()
    for (const nonsense of [undefined, null, 7, 'x', {}, { type: 'nope' }, { type: 'unit.order' }, { type: 'unit.move', unitId: 'x', hex: { q: 0.5, r: 0 } }]) {
      expect(await bench.fails(nonsense)).toBeTruthy()
    }
    await expect(bench.realm.query('nope' as never, {} as never)).rejects.toThrow()
  })

  it('limits snapshots, batches transcript ops, and the ops add up to the query result', async () => {
    const bench = await Bench.start()
    const { id, session } = await bench.working()
    await pause(150)
    bench.events.length = 0
    const replica = new Transcript(await bench.transcript(id))
    const start = Date.now()
    session.say('', 'stream')
    for (let i = 0; i < 300; i++) {
      session.emit({ type: 'transcript', op: { op: 'append', itemId: 'stream', field: 'text', text: `${i} ` } })
      if (i % 20 === 0) await pause(10)
      if (i === 150) await bench.transcript(id)
    }
    await pause(100)
    const elapsed = Date.now() - start
    expect(bench.events.filter((e) => e.type === 'snapshot').length).toBeLessThanOrEqual(Math.ceil(elapsed / 66) + 1)
    expect(bench.events.filter((e) => e.type === 'transcript').length).toBeLessThanOrEqual(Math.ceil(elapsed / 66) + 3)
    for (const op of bench.opsFor(id)) replica.apply(op)
    expect(replica.all()).toEqual(await bench.transcript(id))
    expect(replica.get('stream')).toMatchObject({ text: Array.from({ length: 300 }, (_, i) => `${i} `).join('') })
  })

  it('sends nothing twice: a query result never includes ops that are still to come', async () => {
    const bench = await Bench.start()
    const { id, session } = await bench.working()
    await pause(100)
    session.say('Hello', 's')
    const query = bench.transcript(id)
    const seen = bench.events.length
    const items = await query
    const replica = new Transcript(items)
    session.emit({ type: 'transcript', op: { op: 'append', itemId: 's', field: 'text', text: ' world' } })
    await pause(100)
    for (const event of bench.events.slice(seen)) if (event.type === 'transcript') for (const op of event.ops) if (op.op !== 'upsert') replica.apply(op)
    expect(replica.get('s')).toMatchObject({ text: 'Hello world' })
  })

  it('counts usage per turn, unit and realm, and forwards feature changes', async () => {
    const bench = await Bench.start()
    const { id, session } = await bench.working()
    session.emit({ type: 'usage', delta: { inputTokens: 100, outputTokens: 20, cachedTokens: 50, costUsd: 0.5 } })
    session.emit({ type: 'usage', delta: { inputTokens: 1, outputTokens: 2, cachedTokens: 0 } })
    session.emit({ type: 'features-changed' })
    session.finish('Done.')
    expect(bench.unit(id).usage).toEqual({ inputTokens: 101, outputTokens: 22, cachedTokens: 50, costUsd: 0.5 })
    expect(bench.realm.snapshot()).toMatchObject({ turn: { tokens: 123, costUsd: 0.5 }, totals: { tokens: 123, costUsd: 0.5, ordersGiven: 1 } })
    expect((await bench.transcript(id)).at(-1)).toMatchObject({ type: 'turn-end', tokens: 123, costUsd: 0.5 })
    expect(bench.events).toContainEqual({ type: 'features-changed', unitId: id })
  })

  it('survives listeners that throw, and settings that make no sense', async () => {
    const bench = await Bench.start()
    bench.realm.onEvent(() => { throw new Error('listener') })
    await bench.do({ type: 'settings.update', patch: { stallMinutes: 3, voice: { rate: 2 } } })
    expect(bench.realm.settings).toMatchObject({ stallMinutes: 3, voice: { rate: 2, readBackMs: 1500 } })
    expect(await bench.fails({ type: 'settings.update', patch: { stallMinutes: 'x' as never } })).toMatch(/stallMinutes/)
  })

  it('opens although a probe never answers', async () => {
    const bench = new Bench()
    bench.codex.onProbe = () => new Promise(() => {})
    bench.claude.onProbe = () => { throw new Error('no such file') }
    await bench.open()
    expect(bench.realm.snapshot().engines).toMatchObject([{ id: 'claude', installed: false, problem: 'no such file' }, { id: 'codex', installed: false }])
  })
})
