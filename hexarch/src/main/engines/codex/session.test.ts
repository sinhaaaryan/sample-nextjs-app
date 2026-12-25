import type { EngineEvent } from '@shared/engine'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { describeActions, runAction } from './actions'
import type { BaseFeatures, FeatureSource } from './features'
import { RpcError } from './rpc'
import type { CodexServer, ThreadHandler } from './server'
import { CodexSession } from './session'

/** Orders of events that the real server only produces now and then. */
class FakeServer {
  handler!: ThreadHandler
  answers: Record<string, (params: Record<string, unknown>) => unknown> = {}
  sent: string[] = []
  replies: unknown[] = []
  refused: unknown[] = []

  async request(method: string, params: Record<string, unknown>) {
    this.sent.push(method)
    if (method === 'thread/start') return { thread: { id: 't' }, model: 'm' }
    return this.answers[method]?.(params) ?? {}
  }
  supports = async () => true
  attach = (_id: string, handler: ThreadHandler) => void (this.handler = handler)
  detach = () => {}
  respond = (_id: unknown, result: unknown) => void this.replies.push(result)
  respondError = (id: unknown) => void this.refused.push(id)

  tell(method: string, params: object) {
    this.handler.onNotification(method, { threadId: 't', ...params }, 't')
  }
  started = (id: string) => this.tell('turn/started', { turn: { id } })
  completed = (id: string, status = 'completed') => this.tell('turn/completed', { turn: { id, status } })
}

const base: BaseFeatures = { config: {}, models: [], skills: [], limits: [], stances: { planMode: true, autoReview: true } }

describe('turns', () => {
  let server: FakeServer
  let events: EngineEvent[]
  let session: CodexSession
  const turns = () => events.flatMap((event) => (event.type === 'turn-started' ? ['start'] : event.type === 'turn-ended' ? [event.outcome] : event.type === 'closed' ? ['closed'] : []))
  const requests = () => events.flatMap((event) => (event.type === 'request' ? [event.request] : []))
  const order = (text = 'go') => session.send({ id: 'o', text })

  beforeEach(async () => {
    server = new FakeServer()
    events = []
    const source = { base: async () => base, limitsKey: '[]' } as unknown as FeatureSource
    session = await CodexSession.open(server as unknown as CodexServer, source, { unitId: 'u', cwd: '/repo', config: { stance: 'edits' } }, (event) => events.push(event))
  })
  afterEach(() => vi.useRealTimers())

  it('counts a turn once that is over before its request is answered', async () => {
    server.answers['turn/start'] = () => {
      server.started('1')
      server.completed('1')
      return { turn: { id: '1' } }
    }
    await order()
    expect(turns()).toEqual(['start', 'completed'])
  })

  it('accepts a review whose start and end carry different ids', async () => {
    server.answers['review/start'] = () => ({ turn: { id: 'x' } })
    await order('/review')
    server.started('y')
    server.completed('x')
    server.completed('y')
    expect(turns()).toEqual(['start', 'completed'])
  })

  it('starts a new turn when the one to steer has just ended', async () => {
    let next = 1
    server.answers['turn/start'] = () => ({ turn: { id: String(next++) } })
    server.answers['turn/steer'] = () => {
      setTimeout(() => server.completed('1'))
      throw new RpcError(-32600, 'no active turn to steer')
    }
    await order()
    await order('more')
    expect(turns()).toEqual(['start', 'completed', 'start'])
    server.completed('2')
    expect(turns()).toEqual(['start', 'completed', 'start', 'completed'])
  })

  it('rejects an order the running turn cannot take', async () => {
    server.answers['turn/start'] = () => ({ turn: { id: '1' } })
    server.answers['turn/steer'] = () => {
      throw new RpcError(-32600, 'active turn is not steerable')
    }
    await order()
    await expect(order('more')).rejects.toThrow('cannot take a message')
    expect(turns()).toEqual(['start'])
  })

  it('ends an interrupted turn itself when Codex does not, and ignores a late end', async () => {
    let next = 1
    server.answers['turn/start'] = () => ({ turn: { id: String(next++) } })
    await order()
    vi.useFakeTimers()
    const stopped = session.interrupt()
    await vi.advanceTimersByTimeAsync(10_000)
    await stopped
    vi.useRealTimers()
    expect(turns()).toEqual(['start', 'interrupted'])
    await order()
    server.completed('1', 'interrupted')
    expect(turns()).toEqual(['start', 'interrupted', 'start'])
  })

  it('leaves nothing open when the server dies', async () => {
    server.answers['turn/start'] = () => ({ turn: { id: '1' } })
    await order()
    server.tell('item/agentMessage/delta', { itemId: 'm', delta: 'Hal' })
    server.handler.onRequest(7, 'item/commandExecution/requestApproval', { threadId: 't', itemId: 'c', command: 'ls' }, 't')
    server.handler.onDied(new Error('gone'))
    server.completed('1')
    expect(turns()).toEqual(['start', 'error', 'closed'])
    expect(events.filter((event) => event.type === 'request' || event.type === 'request-resolved').map((event) => event.type)).toEqual(['request', 'request-resolved'])
    expect(events.at(-1)).toEqual({ type: 'closed', error: 'gone' })
    await expect(order()).rejects.toThrow('closed')
  })

  describe('standing requests', () => {
    const outline = () => events.flatMap((event) => (event.type === 'request' ? [event.request.kind] : event.type === 'request-resolved' ? ['resolved'] : event.type === 'turn-started' ? ['start'] : event.type === 'turn-ended' ? ['end'] : []))
    const ask = (id: string) => server.tell('item/completed', { item: { type: 'agentMessage', id, text: 'Hm', questions: [{ title: id }] } })

    beforeEach(async () => {
      let next = 1
      server.answers['turn/start'] = () => ({ turn: { id: String(next++) } })
      await session.configure({ stance: 'plan' })
      await order()
    })

    it('offers a plan before the end of its turn, until something else is ordered', async () => {
      server.tell('item/completed', { item: { type: 'plan', id: 'p', text: 'Plan' } })
      server.completed('1')
      expect(events.find((event) => event.type === 'request')).toMatchObject({ request: { kind: 'plan', standing: true } })
      await order('no')
      expect(outline()).toEqual(['start', 'plan', 'end', 'resolved', 'start'])
    })

    it('drops a plan offered while the next order was already on its way', async () => {
      server.answers['turn/steer'] = () => {
        server.tell('item/completed', { item: { type: 'plan', id: 'p', text: 'Plan' } })
        server.completed('1')
        throw new RpcError(-32600, 'no active turn to steer')
      }
      await order('more')
      expect(outline()).toEqual(['start', 'plan', 'end', 'resolved', 'start'])
    })

    it('keeps a question open while another one is answered', async () => {
      ask('a')
      ask('b')
      server.completed('1')
      const first = events.find((event) => event.type === 'request')
      if (first?.type !== 'request') throw new Error('No request')
      expect(first.request.standing).toBe(true)
      await session.respond(first.request.id, { answers: { 0: 'yes' } })
      expect(outline()).toEqual(['start', 'question', 'question', 'end', 'start', 'resolved'])
      await order()
      expect(outline().at(-1)).toBe('resolved')
    })

    it('keeps a plan, and the stance, when Codex does not take the approval', async () => {
      server.tell('item/completed', { item: { type: 'plan', id: 'p', text: 'Plan' } })
      server.completed('1')
      const plan = requests()[0]!
      const stances: unknown[] = []
      server.answers['turn/start'] = ({ approvalPolicy, sandboxPolicy }) => {
        stances.push([approvalPolicy, (sandboxPolicy as { type: string }).type])
        if (stances.length === 1) throw new RpcError(-32000, 'usage limit')
        return { turn: { id: '2' } }
      }
      await expect(session.respond(plan.id, { optionId: 'edits' })).rejects.toThrow('usage limit')
      expect(outline()).toEqual(['start', 'plan', 'end'])
      expect(events.some((event) => event.type === 'config')).toBe(false)
      await session.say('What now?')
      expect(stances).toEqual([['on-request', 'workspaceWrite'], ['on-request', 'readOnly']])

      server.completed('2')
      server.answers['turn/start'] = () => ({ turn: { id: '3' } })
      await session.respond(plan.id, { optionId: 'edits' })
      expect(outline().at(-1)).toBe('resolved')
      expect(events).toContainEqual({ type: 'config', patch: { stance: 'edits' } })
    })
  })

  it('does not approve before Codex has taken what was said along with it', async () => {
    server.answers['turn/start'] = () => ({ turn: { id: '1' } })
    await order()
    server.handler.onRequest(7, 'item/commandExecution/requestApproval', { threadId: 't', itemId: 'c', command: 'ls' }, 't')
    const { id } = requests()[0]!
    server.answers['turn/steer'] = () => {
      throw new RpcError(-32600, 'active turn is not steerable')
    }
    await expect(session.respond(id, { optionId: 'accept', message: 'then stop' })).rejects.toThrow('cannot take a message')
    expect([server.replies, events.some((event) => event.type === 'request-resolved')]).toEqual([[], false])
    delete server.answers['turn/steer']
    await session.respond(id, { optionId: 'accept', message: 'then stop' })
    expect(server.replies).toEqual([{ decision: 'accept' }])
  })

  it('gives commands that start no turn an empty one', async () => {
    await order('/goal clear')
    expect(turns()).toEqual(['start', 'completed'])
    server.tell('thread/goal/updated', { goal: { objective: 'x', status: 'active' } })
    server.started('1')
    await order('/goal clear')
    expect(turns()).toEqual(['start', 'completed', 'start'])
    server.completed('1')
    await session.configure({ stance: 'plan' })
    await order('/goal all green')
    expect(turns()).toEqual(['start', 'completed', 'start', 'completed', 'start', 'completed'])
    server.answers['thread/goal/clear'] = () => {
      throw new RpcError(-32600, 'no')
    }
    await expect(order('/goal clear')).rejects.toThrow('no')
    expect(turns()).toHaveLength(6)
  })

  it('overrules exactly the review that was shown', async () => {
    const source = { base: async () => base } as unknown as FeatureSource
    const offered = async () => (await describeActions(session, base, [])).find(({ id }) => id.startsWith('approve-denied'))
    const block = (reviewId: string, command: string) =>
      server.tell('item/autoApprovalReview/completed', { turnId: '1', reviewId, review: { status: 'denied' }, action: { type: 'command', command: `/bin/bash -lc '${command}'`, cwd: '/repo/app' } })
    const allowed: unknown[] = []
    server.answers['thread/approveGuardianDeniedAction'] = ({ event }) => void allowed.push((event as { id: string }).id)
    expect(await offered()).toBeUndefined()
    block('r1', 'npm publish\necho \u202ex')
    const first = await offered()
    expect(first).toMatchObject({ danger: true, description: expect.stringContaining('`npm publish\necho \\u{202e}x` in /repo/app') })
    block('r2', 'rm -rf ~/work')
    await expect(runAction(session, source, first!.id, {})).rejects.toThrow('no longer the last thing')
    expect(allowed).toEqual([])
    await runAction(session, source, (await offered())!.id, {})
    expect(allowed).toEqual(['r2'])
    expect(await offered()).toBeUndefined()
  })

  it('refuses requests it cannot present', () => {
    server.handler.onRequest(8, 'item/tool/call', { threadId: 't' }, 't')
    expect(server.refused).toEqual([8])
    expect(events.some((event) => event.type === 'request')).toBe(false)
  })

  it('waits for a turn that is being started before it interrupts', async () => {
    let release = () => {}
    const started = new Promise<void>((resolve) => (release = resolve))
    server.answers['turn/start'] = async () => {
      await started
      return { turn: { id: '1' } }
    }
    server.answers['turn/interrupt'] = () => server.completed('1', 'interrupted')
    const sent = order()
    const stopped = session.interrupt()
    release()
    await Promise.all([sent, stopped])
    expect(turns()).toEqual(['start', 'interrupted'])
  })
})
