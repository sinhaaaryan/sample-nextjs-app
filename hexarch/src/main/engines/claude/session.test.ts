import { mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Options, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { EngineEvent, EngineSession, OpenOptions } from '@shared/engine'
import { createClaudeAdapter } from './index'
import type { ClaudeSdk } from './sdk'

/** Stands in for a Claude Code process: the test plays the engine's side. */
class FakeProcess {
  readonly received: SDKUserMessage[] = []
  closed = false
  interrupt = vi.fn(async () => ({ still_queued: [] as string[] }))
  setPermissionMode = vi.fn(async (mode: string) => ({ mode }))
  setModel = vi.fn(async () => {})
  applyFlagSettings = vi.fn(async () => {})
  rewindFiles = vi.fn(async () => ({ canRewind: true, filesChanged: ['a'] }))
  mcpServerStatus = async () => []
  getContextUsage = async () => ({ maxTokens: 0 })
  usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET = async () => ({ session: { model_usage: {}, total_cost_usd: 0 }, rate_limits: null })
  initializationResult = async () => ({ commands: [], agents: [], models: [], account: {} })
  private readonly queue: SDKMessage[] = []
  private wake: () => void = () => {}
  private failure: Error | undefined

  constructor(readonly prompt: AsyncIterable<SDKUserMessage>, readonly options: Options) {
    void (async () => { for await (const message of prompt) this.received.push(message) })()
  }

  say(fields: object): void {
    this.queue.push({ uuid: 'u', session_id: 's1', ...fields } as unknown as SDKMessage)
    this.wake()
  }
  init(session_id = 's1'): void {
    this.say({ type: 'system', subtype: 'init', session_id, model: 'm', permissionMode: 'default' })
  }
  state(state: string): void {
    this.say({ type: 'system', subtype: 'session_state_changed', state })
  }
  result(ids: string[], extra: object = {}): void {
    this.say({ type: 'result', subtype: 'success', is_error: false, result: '', modelUsage: {}, total_cost_usd: 0, duration_ms: 1, user_message_uuids: ids, ...extra })
  }
  crash(message: string): void {
    this.failure = new Error(message)
    this.wake()
  }
  close(): void {
    this.closed = true
    this.wake()
  }
  async *[Symbol.asyncIterator](): AsyncGenerator<SDKMessage> {
    while (true) {
      const next = this.queue.shift()
      if (next) yield next
      else if (this.failure) throw this.failure
      else if (this.closed) return
      else await new Promise<void>((resolve) => { this.wake = resolve })
    }
  }
}

const processes: FakeProcess[] = []
const forkSession = vi.fn(async () => ({ sessionId: 'forked' }))
const deleteSession = vi.fn(async () => {})
const messages = ['m1', 'a1', 'm2', 'a2'].map((uuid) => ({ uuid, type: uuid.startsWith('m') ? 'user' : 'assistant', message: { id: uuid, content: uuid }, parent_tool_use_id: null, session_id: 's1' }))

function setup(prepare?: (process: FakeProcess) => void) {
  const sdk = {
    query: ({ prompt, options }: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => {
      const process = new FakeProcess(prompt, options)
      prepare?.(process)
      processes.push(process)
      return process
    },
    getSessionMessages: async () => messages,
    getSessionInfo: async (id: string) => (id === 's1' ? { sessionId: id } : undefined),
    forkSession,
    deleteSession,
  } as unknown as ClaudeSdk
  return createClaudeAdapter({ resolveBinary: async () => '/bin/claude', env: async () => ({ PATH: '/bin', CLAUDECODE: '1', IS_SANDBOX: '1' }), log: () => {} }, sdk)
}

async function open(options: Partial<OpenOptions> = {}, prepare?: (process: FakeProcess) => void) {
  const events: EngineEvent[] = []
  const session = await setup(prepare).open({ unitId: 'u', cwd: '/p', config: { stance: 'ask' }, ...options }, (event) => events.push(event))
  const count = (type: EngineEvent['type']) => events.filter((event) => event.type === type).length
  const all = <T extends EngineEvent['type']>(type: T) => events.filter((event): event is Extract<EngineEvent, { type: T }> => event.type === type)
  return { session, events, count, all, process: processes.at(-1)! }
}

const settle = () => vi.advanceTimersByTimeAsync(1)
const canUse = (process: FakeProcess, id: string, signal = new AbortController().signal, extra: object = {}) =>
  process.options.canUseTool!('Bash', { command: id }, { signal, requestId: id, toolUseID: `t-${id}`, ...extra } as never)

beforeEach(() => {
  vi.useFakeTimers()
  processes.length = 0
  forkSession.mockClear()
  deleteSession.mockClear()
})
afterEach(() => vi.useRealTimers())

describe('starting', () => {
  it('uses the installed binary and hides that it runs inside another session', async () => {
    const { process } = await open({ config: { stance: 'plan', model: 'default' } })
    expect(process.options).toMatchObject({ pathToClaudeCodeExecutable: '/bin/claude', permissionMode: 'plan', model: undefined, settingSources: ['user', 'project', 'local'] })
    expect(process.options.env).not.toHaveProperty('CLAUDECODE')
  })

  it('rejects with a reason and does not also report a closed session', async () => {
    const events: EngineEvent[] = []
    const adapter = setup((process) => { process.initializationResult = async () => { throw new Error("process exited with code 1. stderr: error: unknown option '--x'") } })
    await expect(adapter.open({ unitId: 'u', cwd: '/p', config: { stance: 'ask' } }, (event) => events.push(event))).rejects.toThrow('claude update')
    expect(events).toEqual([])
    expect(processes[0]!.closed).toBe(true)
  })

  it('starts over, under another id, when the conversation is no longer on disk', async () => {
    const gone = (process: FakeProcess) => {
      if (process.options.resume) process.initializationResult = async () => { throw new Error('Claude Code returned an error result: No conversation found with session ID: s1') }
    }
    const { session, all, process } = await open({ resume: 's1' }, gone)
    expect(process.options.sessionId).toBeTruthy()
    expect(session.sessionId).toBe(process.options.sessionId)
    expect(all('session')).toEqual([{ type: 'session', sessionId: process.options.sessionId }])
    expect(all('transcript')).toMatchObject([{ op: { item: { type: 'notice', level: 'warning' } } }])
  })

  it('opens the terminal on a conversation, also on one that nothing was said in', async () => {
    const args = async (sessionId?: string) => (await setup().terminalCommand({ sessionId, cwd: '/p' })).args
    expect(await args('s1')).toEqual(['--resume', 's1'])
    expect(await args('unused')).toEqual(['--session-id', 'unused'])
    expect(await args()).toEqual([])
  })

  it('says how to install Claude Code when it is missing', async () => {
    const adapter = createClaudeAdapter({ resolveBinary: async () => undefined, env: async () => ({}), log: () => {} }, {} as ClaudeSdk)
    expect(await adapter.probe()).toMatchObject({ installed: false, fix: expect.stringContaining('install.sh') })
    await expect(adapter.open({ unitId: 'u', cwd: '/p', config: { stance: 'ask' } }, () => {})).rejects.toThrow('not installed')
    expect((await adapter.features('/p')).models).toEqual([])
  })
})

describe('orders', () => {
  it('sends the order id as the message id, and marks a steer', async () => {
    const { session, process, count } = await open()
    await session.send({ id: 'a', text: 'hi' })
    await session.send({ id: 'b', text: 'and', images: [{ mediaType: 'image/png', data: 'AA' }] })
    await settle()
    expect(process.received).toMatchObject([
      { uuid: 'a', message: { content: 'hi' } },
      { uuid: 'b', priority: 'next', message: { content: [{ type: 'image' }, { type: 'text', text: 'and' }] } },
    ])
    expect(process.received[0]).not.toHaveProperty('priority')
    expect(count('turn-started')).toBe(1)
  })

  it('reports a failed turn once, and stays usable', async () => {
    const { session, process, all } = await open()
    await session.send({ id: 'a', text: 'hi' })
    process.init()
    process.result(['a'], { is_error: true, result: 'Invalid API key · Please run /login' })
    process.state('idle')
    await settle()
    expect(all('turn-ended')).toMatchObject([{ outcome: 'error', error: expect.stringContaining('claude auth login') }])
    await session.send({ id: 'b', text: 'again' })
    expect(all('turn-started')).toHaveLength(2)
  })
})

describe('interrupting', () => {
  it('withdraws open requests and waits for the engine to end the turn', async () => {
    const { session, process, all, events } = await open()
    await session.send({ id: 'a', text: 'hi' })
    process.init()
    await settle()
    const abort = new AbortController()
    const answer = canUse(process, 'r1', abort.signal)
    process.interrupt.mockImplementation(async () => {
      abort.abort()
      process.result(['a'], { subtype: 'error_during_execution', is_error: true, errors: ['[ede_diagnostic] x'], terminal_reason: 'aborted_tools' })
      return { still_queued: [] }
    })
    await session.interrupt()
    expect(await answer).toMatchObject({ behavior: 'deny' })
    expect(all('request-resolved')).toEqual([{ type: 'request-resolved', requestId: 'r1' }])
    expect(all('turn-ended')).toMatchObject([{ outcome: 'interrupted', error: undefined }])
    expect(events.findIndex((e) => e.type === 'request-resolved')).toBeLessThan(events.findIndex((e) => e.type === 'turn-ended'))
  })

  it('ends the turn itself when no result comes, and ignores one that comes late', async () => {
    const { session, process, all } = await open()
    await session.send({ id: 'a', text: 'hi' })
    const done = session.interrupt()
    await vi.advanceTimersByTimeAsync(5000)
    await done
    expect(all('turn-ended')).toMatchObject([{ outcome: 'interrupted' }])
    await session.send({ id: 'b', text: 'next' })
    process.result(['a'], { is_error: true, subtype: 'error_during_execution', errors: [], terminal_reason: 'aborted_streaming' })
    await settle()
    expect(all('turn-ended')).toHaveLength(1)
    process.result(['b'])
    await settle()
    expect(all('turn-ended')).toMatchObject([{}, { outcome: 'completed' }])
  })

  it('stops a process that does not react at all', async () => {
    const { session, process, events } = await open()
    await session.send({ id: 'a', text: 'hi' })
    process.interrupt.mockImplementation(() => new Promise(() => {}))
    const done = session.interrupt()
    await vi.advanceTimersByTimeAsync(10_000)
    await done
    expect(events.slice(-2)).toMatchObject([{ type: 'turn-ended', outcome: 'interrupted' }, { type: 'closed', error: expect.stringContaining('did not react') }])
    expect(process.closed).toBe(true)
  })

  it('does nothing when idle', async () => {
    const { session, process } = await open()
    await session.interrupt()
    expect(process.interrupt).not.toHaveBeenCalled()
  })
})

describe('requests', () => {
  it('keeps several open and answers each on its own', async () => {
    const { session, process, all } = await open()
    await session.send({ id: 'a', text: 'hi' })
    const first = canUse(process, 'r1')
    const second = canUse(process, 'r2', undefined, { agentID: 'agent' })
    expect(all('request')).toMatchObject([{ request: { id: 'r1' } }, { request: { id: 'r2', escortId: 'agent' } }])
    await session.respond('r2', { optionId: 'allow' })
    expect(await second).toMatchObject({ behavior: 'allow' })
    await expect(session.respond('r1', { optionId: 'nonsense' })).rejects.toThrow()
    await session.respond('r1', { optionId: 'deny', message: 'no' })
    expect(await first).toMatchObject({ behavior: 'deny' })
    await expect(session.respond('r1', { optionId: 'allow' })).rejects.toThrow('no longer waiting')
    expect(all('request-resolved')).toHaveLength(2)
  })

  it('passes on what was said along with an approval', async () => {
    const { session, process } = await open()
    await session.send({ id: 'a', text: 'hi' })
    const answer = canUse(process, 'r1')
    await session.respond('r1', { optionId: 'allow', message: 'then stop' })
    await answer
    await settle()
    expect(process.received.at(-1)).toMatchObject({ priority: 'next', message: { content: 'then stop' } })
  })

  it('looks up what an edit would replace and where it leads', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'hexarch-claude-'))
    try {
      writeFileSync(join(cwd, 'big.json'), '')
      truncateSync(join(cwd, 'big.json'), 3_000_000)
      symlinkSync('/nowhere/.bashrc', join(cwd, 'notes.md'))
      const { process, all } = await open({ cwd })
      const ask = (file_path: string) => void process.options.canUseTool!('Write', { file_path, content: 'x' }, { signal: new AbortController().signal, requestId: file_path, toolUseID: 't' } as never)
      ask(join(cwd, 'big.json'))
      ask(join(cwd, 'notes.md'))
      ask(join(cwd, 'new.md'))
      expect(all('request').map(({ request }) => request.kind === 'permission' && [request.tool.diffs?.[0]?.status, request.tool.warnings])).toEqual([
        ['modified', ['Replaces big.json; its current contents are too large to show.']],
        ['added', ['notes.md leads through a link to /nowhere/.bashrc.']],
        ['added', undefined],
      ])
    } finally {
      rmSync(cwd, { recursive: true })
    }
  })
})

describe('ending', () => {
  const busy = async () => {
    const opened = await open()
    await opened.session.send({ id: 'a', text: 'hi' })
    opened.process.init()
    opened.process.say({ type: 'assistant', parent_tool_use_id: null, message: { id: 'm', content: [{ type: 'tool_use', id: 't', name: 'Bash', input: { command: 'x' } }] } })
    await settle()
    return { ...opened, answer: canUse(opened.process, 'r1') }
  }
  const checkEnd = ({ events, count }: { events: EngineEvent[]; count(type: EngineEvent['type']): number }) => {
    expect([count('turn-started'), count('turn-ended'), count('request-resolved'), count('closed')]).toEqual([1, 1, 1, 1])
    expect(events.at(-1)!.type).toBe('closed')
    const last = events.findLast((event) => event.type === 'transcript')
    expect(last).toMatchObject({ op: { item: { id: 't', status: 'failed' } } })
  }

  it('leaves nothing open after a crash', async () => {
    const opened = await busy()
    opened.process.crash('Claude Code process exited with code 137')
    await settle()
    checkEnd(opened)
    expect(opened.all('turn-ended')).toMatchObject([{ outcome: 'error', error: expect.stringContaining('137') }])
    expect(await opened.answer).toMatchObject({ behavior: 'deny' })
    await expect(opened.session.send({ id: 'b', text: 'x' })).rejects.toThrow('closed')
    await opened.session.close()
    expect(opened.count('closed')).toBe(1)
  })

  it('leaves nothing open after closing during a turn', async () => {
    const opened = await busy()
    await opened.session.close()
    checkEnd(opened)
    expect(opened.all('closed')).toEqual([{ type: 'closed', error: undefined }])
    expect(opened.process.closed).toBe(true)
  })
})

describe('rewinding', () => {
  const resumed = async (): Promise<{ session: EngineSession } & Awaited<ReturnType<typeof open>>> => open({ resume: 's1' })

  it('restarts the conversation from just before the message', async () => {
    const { session, process, count } = await resumed()
    expect(await session.act('rewind', { checkpoint: 'm2', what: 'both' })).toMatchObject({ rewoundToItemId: 'm2', message: expect.stringContaining('Restored 1 file') })
    expect(process.closed).toBe(true)
    expect(processes[1]!.options).toMatchObject({ resume: 's1', resumeSessionAt: 'a1' })
    expect(count('closed')).toBe(0)
  })

  it('points to a copy without what was taken out, until something new is said', async () => {
    const { session, all } = await resumed()
    await session.act('rewind', { checkpoint: 'm2', what: 'conversation' })
    expect(forkSession).toHaveBeenCalledWith('s1', expect.objectContaining({ upToMessageId: 'a1' }))
    expect(all('session').at(-1)).toEqual({ type: 'session', sessionId: 'forked' })
    expect(deleteSession).not.toHaveBeenCalled()

    await session.send({ id: 'n', text: 'instead' })
    processes[1]!.init()
    await settle()
    expect(processes[1]!.received).toHaveLength(1)
    expect(all('session').at(-1)).toMatchObject({ sessionId: 's1' })
    expect(deleteSession).toHaveBeenCalledWith('forked', { dir: '/p' })
  })

  it('leaves the copy to whoever resumes it after closing', async () => {
    const { session, all } = await resumed()
    await session.act('rewind', { checkpoint: 'm2', what: 'conversation' })
    await session.close()
    expect(all('session').at(-1)).toEqual({ type: 'session', sessionId: 'forked' })
    expect(deleteSession).not.toHaveBeenCalled()
  })

  it('starts over when going back to the first message, and says so at once', async () => {
    const { session, all } = await resumed()
    await session.act('rewind', { checkpoint: 'm1', what: 'conversation' })
    const { options } = processes[1]!
    expect(options).not.toHaveProperty('resume')
    expect(options.sessionId).toBeTruthy()
    expect(all('session').at(-1)).toEqual({ type: 'session', sessionId: options.sessionId })
    expect(session.sessionId).toBe(options.sessionId)
  })

  it('refuses while a turn runs, and for unknown messages', async () => {
    const { session, process } = await resumed()
    await expect(session.act('rewind', { checkpoint: 'gone', what: 'both' })).rejects.toThrow('does not have this message')
    expect(process.rewindFiles).not.toHaveBeenCalled()
    await session.send({ id: 'a', text: 'hi' })
    await expect(session.act('rewind', { checkpoint: 'm2', what: 'both' })).rejects.toThrow('interrupt')
  })

  it('takes over a stance the engine changed', async () => {
    const { session, process } = await resumed()
    process.say({ type: 'system', subtype: 'status', status: null, permissionMode: 'acceptEdits' })
    await settle()
    await session.act('rewind', { checkpoint: 'm2', what: 'conversation' })
    expect(processes[1]!.options.permissionMode).toBe('acceptEdits')
  })
})
