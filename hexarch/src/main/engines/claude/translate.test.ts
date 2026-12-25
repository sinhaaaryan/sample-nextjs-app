import { readFileSync } from 'node:fs'
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { describe, expect, it } from 'vitest'
import type { EngineEvent } from '@shared/engine'
import type { TranscriptItem, Usage } from '@shared/types'
import { Translator } from './translate'
import { TurnTracker } from './turns'
import { UsageMeter } from './usage'

type Recorded = SDKMessage | { type: 'order'; uuid: string }

/** Plays a recorded stream through the translator and the turn tracker, the way a session does. */
function replay(name: string) {
  const recorded = readFileSync(new URL(`./fixtures/${name}.jsonl`, import.meta.url), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Recorded)
  const translator = new Translator({ cwd: '/work/proj', now: () => 1 })
  translator.configured({ stance: name === 'plan' ? 'plan' : 'ask' })
  translator.setWindow(200_000)
  const turns = new TurnTracker(() => 1)
  const events: EngineEvent[] = []
  for (const message of recorded) {
    if (message.type === 'order') {
      events.push(...turns.sent(message.uuid))
      continue
    }
    if (message.type === 'system' && message.subtype === 'init') events.push(...turns.announced())
    if (message.type === 'system' && message.subtype === 'session_state_changed') {
      if (message.state === 'idle') events.push(...turns.idle())
      else turns.running()
    }
    events.push(...translator.translate(message))
    if (message.type === 'result') events.push(...turns.result(message, translator.error))
  }
  const items = new Map<string, TranscriptItem>()
  for (const event of events) {
    if (event.type !== 'transcript') continue
    const { op } = event
    if (op.op === 'upsert') items.set(op.item.id, { ...op.item })
    else if (op.op === 'append') {
      const item = items.get(op.itemId)
      if (item?.type !== 'assistant' && item?.type !== 'thinking') throw new Error('append to an item that was never announced')
      item.text += op.text
    }
  }
  const usage: Usage = { inputTokens: 0, outputTokens: 0, cachedTokens: 0, costUsd: 0 }
  for (const event of events) {
    if (event.type !== 'usage') continue
    for (const [key, value] of Object.entries(event.delta)) usage[key as keyof Usage] = (usage[key as keyof Usage] ?? 0) + value
  }
  const result = recorded.findLast((message) => message.type === 'result')
  return {
    events, usage, translator, items: [...items.values()],
    of: <T extends EngineEvent['type']>(type: T) => events.filter((event): event is Extract<EngineEvent, { type: T }> => event.type === type),
    models: result?.type === 'result' ? result.modelUsage : {},
  }
}

const tools = (items: TranscriptItem[]) => items.filter((item) => item.type === 'tool')

describe('recorded streams', () => {
  it('folds a steer into the running turn', () => {
    const { of, items, events } = replay('steered')
    expect(of('turn-started')).toHaveLength(1)
    expect(of('turn-ended')).toMatchObject([{ outcome: 'completed' }])
    expect(tools(items).map(({ name, title, status }) => [name, title, status])).toEqual([
      ['Bash', 'touch made.txt && echo made', 'done'], ['Read', 'a.txt', 'done'], ['Edit', 'a.txt', 'done'],
    ])
    expect(tools(items)[0]).toMatchObject({ output: 'made', exitCode: 0 })
    expect(tools(items)[2]!.diffs).toMatchObject([{ path: 'a.txt', insertions: 1, deletions: 1 }])
    expect(items.at(-1)).toMatchObject({ type: 'assistant', text: 'done\n\nBANANA', streaming: false })
    expect(events.findLast((event) => event.type === 'suggestion')).toBeDefined()
  })

  it('finishes streamed text with the same id and the same words', () => {
    const { events } = replay('steered')
    const streamed = new Map<string, string>()
    for (const event of events) {
      if (event.type !== 'transcript') continue
      const { op } = event
      if (op.op === 'append') streamed.set(op.itemId, streamed.get(op.itemId)! + op.text)
      else if (op.op === 'upsert' && op.item.type === 'assistant') {
        if (op.item.streaming) streamed.set(op.item.id, op.item.text)
        else expect(streamed.get(op.item.id)).toBe(op.item.text)
      }
    }
    expect(streamed.size).toBeGreaterThan(0)
  })

  it('ends an interrupted turn as interrupted and keeps the partial reply', () => {
    const { of, items } = replay('interrupted')
    expect(of('turn-ended')).toMatchObject([{ outcome: 'interrupted', error: undefined }])
    const reply = items.find((item) => item.type === 'assistant')
    expect(reply).toMatchObject({ streaming: false })
    expect(items.some((item) => JSON.stringify(item).includes('Request interrupted'))).toBe(false)
  })

  it('shows the output of a command that needs no model', () => {
    const { of, items } = replay('local-command')
    expect(of('turn-started')).toHaveLength(1)
    expect(of('turn-ended')).toMatchObject([{ outcome: 'completed' }])
    expect(items).toMatchObject([{ type: 'assistant', text: expect.stringContaining('## Context Usage') }])
  })

  it('follows todos without showing the tools that keep them', () => {
    const { of, items } = replay('todos-and-question')
    expect(of('todos').map(({ todos }) => todos.map((todo) => todo.status))).toEqual([
      ['pending'], ['pending', 'pending'], ['active', 'pending'], ['done', 'pending'],
    ])
    expect(tools(items).map(({ name, status }) => [name, status])).toEqual([['AskUserQuestion', 'done'], ['Bash', 'denied']])
  })

  it('reports how much of a plan limit is used', () => {
    expect([...replay('todos-and-question').translator.limits.values()]).toEqual([{ label: 'Weekly limit', usedPercent: 50, resetsAt: 1_800_000_000_000 }])
  })

  it('tells the work of subagents apart, and gives the turn after background work its own start and end', () => {
    const { of, items, events } = replay('subagents')
    expect(events.filter((event) => event.type === 'turn-started' || event.type === 'turn-ended').map((event) => event.type))
      .toEqual(['turn-started', 'turn-ended', 'turn-started', 'turn-ended'])
    const escorts = new Map(of('escort').map(({ escort }) => [escort.id, escort]))
    expect([...escorts.values()].map(({ name, status }) => [name, status])).toEqual([['general-purpose', 'done'], ['general-purpose', 'done']])
    const escorted = items.filter((item) => item.escortId)
    expect(escorted.map((item) => item.type)).toEqual(expect.arrayContaining(['tool', 'assistant']))
    expect(escorted.every((item) => escorts.has(item.escortId!))).toBe(true)
    expect(items.some((item) => item.type === 'user')).toBe(false)
    expect(items.filter((item) => item.type === 'tool' && item.status === 'running')).toEqual([])
  })

  it('shows the plan and reports the stance the approval switched to', () => {
    const { of, items } = replay('plan')
    expect(items.filter((item) => item.type === 'plan')).toHaveLength(1)
    expect(of('config')).toEqual([{ type: 'config', patch: { stance: 'edits' } }])
  })

  it('adds up to the totals Claude Code reports, not double', () => {
    // The first turn of a session: its result covers exactly what the meter saw.
    const { usage, models } = replay('todos-and-question')
    const total = Object.values(models).reduce((sum, model) => ({
      input: sum.input + model.inputTokens + model.cacheCreationInputTokens, output: sum.output + model.outputTokens, cached: sum.cached + model.cacheReadInputTokens, cost: sum.cost + model.costUSD,
    }), { input: 0, output: 0, cached: 0, cost: 0 })
    expect(usage.inputTokens).toBe(total.input)
    expect(usage.outputTokens).toBe(total.output)
    expect(usage.cachedTokens).toBe(total.cached)
    expect(usage.costUsd).toBeCloseTo(total.cost)
  })
})

const message = (fields: object): SDKMessage => ({ uuid: 'u', session_id: 's', parent_tool_use_id: null, ...fields }) as unknown as SDKMessage
const call = (id: string, name: string, input: object, extra: object = {}): SDKMessage =>
  message({ type: 'assistant', message: { id: `msg-${id}`, content: [{ type: 'tool_use', id, name, input }] }, ...extra })
const system = (subtype: string, fields: object = {}): SDKMessage => message({ type: 'system', subtype, ...fields })

describe('translator', () => {
  const notices = (events: EngineEvent[]) => events.flatMap((event) => (event.type === 'transcript' && event.op.op === 'upsert' && event.op.item.type === 'notice' ? [event.op.item] : []))

  it('closes what a dead process left open', () => {
    const translator = new Translator({ cwd: '/p', now: () => 5 })
    translator.translate(call('t1', 'Bash', { command: 'sleep 9' }))
    translator.translate(system('task_started', { task_id: 'a1', description: 'dig', subagent_type: 'Explore', is_backgrounded: true }))
    translator.translate(call('t2', 'Read', { file_path: '/p/a' }, { agent_id: 'a1' }))
    // The turn ends, the background subagent goes on.
    expect(translator.settle()).toMatchObject([{ op: { item: { id: 't1', status: 'failed' } } }, { type: 'activity', text: '' }])
    expect(translator.runningTasks).toHaveLength(1)
    const events = translator.settle(true)
    expect(events).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'escort', escort: expect.objectContaining({ id: 'a1', status: 'stopped' }) })]))
    expect(events).toMatchObject([{ op: { item: { id: 't2', status: 'failed' } } }, { type: 'escort' }, { type: 'features-changed' }])
    expect(translator.settle(true)).toEqual([])
  })

  it('keeps a refused sign-in for the end of the turn, with what to do about it', () => {
    const translator = new Translator({ cwd: '/p' })
    const events = translator.translate(message({ type: 'assistant', error: 'authentication_failed', message: { id: 'm', model: '<synthetic>', content: [{ type: 'text', text: 'Invalid API key' }] } }))
    expect(events).toEqual([])
    expect(translator.error).toContain('claude auth login')
    translator.turnStarted()
    expect(translator.error).toBeUndefined()
  })

  it('counts up one notice for the retries of a turn', () => {
    const translator = new Translator({ cwd: '/p' })
    const retry = (attempt: number) => system('api_retry', { attempt, max_retries: 10, retry_delay_ms: 4000, error_status: 529, error: 'overloaded' })
    const [first, second] = [1, 2].map((attempt) => notices(translator.translate(retry(attempt)))[0]!)
    expect(second!.id).toBe(first!.id)
    expect(second!.text).toBe('Claude is overloaded. Trying again in 4s (attempt 2 of 10).')
  })

  it('warns about a limit once', () => {
    const translator = new Translator({ cwd: '/p' })
    const limit = message({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed_warning', rateLimitType: 'five_hour', utilization: 0.91, resetsAt: 1_800_000_000 } })
    expect(notices(translator.translate(limit))).toMatchObject([{ level: 'warning', text: expect.stringContaining('Close to the 5-hour limit') }])
    expect(translator.translate(limit)).toEqual([])
  })

  it('marks compaction and an emptied conversation', () => {
    const translator = new Translator({ cwd: '/p', todos: [{ id: '1', text: 'x', status: 'pending' }] })
    translator.setWindow(200_000)
    expect(translator.translate(system('compact_boundary', { compact_metadata: { trigger: 'manual', pre_tokens: 23_000, post_tokens: 4600 } })))
      .toMatchObject([{ op: { item: { type: 'compaction', text: '23k → 4.6k tokens' } } }, { type: 'context', context: { used: 4600 } }])
    translator.translate(message({ type: 'conversation_reset', new_conversation_id: 'n' }))
    expect(translator.todos).toEqual([])
  })

  it('shows a command as background work only once it is', () => {
    const translator = new Translator({ cwd: '/p' })
    translator.translate(call('t1', 'Bash', { command: 'npm run dev' }))
    expect(translator.waitingFor).toEqual(['t1'])
    expect(translator.translate(system('task_started', { task_id: 'b1', tool_use_id: 't1', description: 'dev server', task_type: 'local_bash', is_backgrounded: false }))).toEqual([])
    expect(translator.translate(system('task_updated', { task_id: 'b1', patch: { is_backgrounded: true } })))
      .toMatchObject([{ type: 'escort', escort: { id: 'b1', name: 'Background command', status: 'working' } }, { type: 'features-changed' }])
  })

  it('does not tell the user about a change they made themselves', () => {
    const translator = new Translator({ cwd: '/p' })
    translator.configured({ stance: 'plan' })
    expect(translator.translate(system('status', { status: null, permissionMode: 'plan' }))).toEqual([])
    expect(translator.translate(system('status', { status: null, permissionMode: 'default' }))).toEqual([{ type: 'config', patch: { stance: 'ask' } }])
  })
})

describe('usage meter', () => {
  const model = (outputTokens: number) => ({ m: { inputTokens: 0, outputTokens, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } }) as unknown as Parameters<UsageMeter['result']>[0]

  it('does not count what a resumed session spent before', () => {
    const meter = new UsageMeter(false)
    meter.baseline(model(100), 1)
    expect(meter.message({ output_tokens: 10 })).toMatchObject({ outputTokens: 10 })
    expect(meter.result(model(115), 1.5)).toEqual({ inputTokens: 0, outputTokens: 5, cachedTokens: 0, costUsd: 0.5 })
  })

  it('takes the first totals as the baseline when none could be read', () => {
    const meter = new UsageMeter(false)
    expect(meter.result(model(100), 1)).toBeUndefined()
    expect(meter.result(model(120), 1)).toMatchObject({ outputTokens: 20 })
  })

  it('is not confused by the zeros of a failed start', () => {
    const meter = new UsageMeter(true)
    meter.result(model(50), 1)
    expect(meter.result({}, 0)).toBeUndefined()
    expect(meter.result(model(60), 1)).toMatchObject({ outputTokens: 10 })
  })
})
