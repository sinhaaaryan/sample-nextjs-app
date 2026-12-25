import type { EngineEvent } from '@shared/engine'
import type { TranscriptItem } from '@shared/types'
import { describe, expect, it } from 'vitest'
import { clip, describePermissions, describeTurnError, toFileDiff, unwrapShell } from './format'
import type { Notification, ThreadItem, Turn, SpecialPath } from './protocol'
import { agentTurn, createThreadState, historyToTranscript, settle, translate, type Escorts } from './translate'

const CWD = '/repo'
const NOW = 1000

function thread(escortId?: string) {
  const state = createThreadState(CWD, escortId)
  const escorts: Escorts = new Map()
  const tell = (method: string, params: object) => translate(state, escorts, { method, params: { threadId: 't', ...params } } as Notification, NOW)
  return { state, escorts, tell }
}

const upserts = (events: EngineEvent[]): TranscriptItem[] => events.flatMap((event) => (event.type === 'transcript' && event.op.op === 'upsert' ? [event.op.item] : []))
const command = (rest: object = {}): ThreadItem => ({ type: 'commandExecution', id: 'c', command: "/bin/zsh -lc 'npm test'", status: 'inProgress', ...rest })
const tokens = (input: number, output: number, cached = 0) => ({ totalTokens: input + output, inputTokens: input, cachedInputTokens: cached, outputTokens: output })

describe('text', () => {
  it('shows a message from its first text on, never while empty', () => {
    const { state, tell } = thread()
    expect(tell('item/started', { item: { type: 'agentMessage', id: 'm', text: '' } })).toEqual([{ type: 'activity', text: 'Writing' }])
    expect(upserts(tell('item/agentMessage/delta', { itemId: 'm', delta: 'Hel' }))).toEqual([{ type: 'assistant', id: 'm', at: NOW, text: 'Hel', streaming: true }])
    expect(tell('item/agentMessage/delta', { itemId: 'm', delta: 'lo' })).toEqual([{ type: 'transcript', op: { op: 'append', itemId: 'm', field: 'text', text: 'lo' } }])
    expect(upserts(tell('item/completed', { item: { type: 'agentMessage', id: 'm', text: 'Hello' } }))).toEqual([{ type: 'assistant', id: 'm', at: NOW, text: 'Hello' }])
    expect(state.streamed.size).toBe(0)
  })

  it('shows either the summary or the raw reasoning', () => {
    const { tell } = thread()
    tell('item/reasoning/summaryTextDelta', { itemId: 'r', delta: 'One' })
    expect(tell('item/reasoning/textDelta', { itemId: 'r', delta: 'raw' })).toEqual([])
    expect(tell('item/reasoning/summaryPartAdded', { itemId: 'r', summaryIndex: 1 })).toEqual([{ type: 'transcript', op: { op: 'append', itemId: 'r', field: 'text', text: '\n\n' } }])
    expect(upserts(tell('item/completed', { item: { type: 'reasoning', id: 'r', summary: ['One', 'Two'], content: ['raw'] } }))).toMatchObject([{ type: 'thinking', text: 'One\n\nTwo' }])
  })

  it('closes what an interrupted turn left open, except commands', () => {
    const { state, tell } = thread()
    tell('item/agentMessage/delta', { itemId: 'm', delta: 'Half' })
    tell('item/started', { item: command() })
    tell('item/started', { item: { type: 'fileChange', id: 'f', changes: [], status: 'inProgress' } })
    tell('item/started', { item: { type: 'mcpToolCall', id: 'x', server: 's', tool: 't', status: 'inProgress' } })
    expect(upserts(settle(state, NOW, false))).toMatchObject([
      { id: 'm', text: 'Half', streaming: false },
      { id: 'f', status: 'denied' },
      { id: 'x', status: 'failed' },
    ])
    expect(upserts(settle(state, NOW, true))).toMatchObject([{ id: 'c', status: 'failed' }])
    expect(settle(state, NOW, true)).toEqual([])
  })
})

describe('tools', () => {
  it('follows a command', () => {
    const { tell } = thread()
    const started = tell('item/started', { item: command() })
    expect(upserts(started)).toEqual([{ type: 'tool', id: 'c', at: NOW, name: 'Shell', kind: 'command', title: 'npm test', status: 'running' }])
    expect(started).toContainEqual({ type: 'activity', text: 'Running npm test' })
    expect(tell('item/commandExecution/outputDelta', { itemId: 'c', delta: 'ok' })).toEqual([{ type: 'transcript', op: { op: 'append', itemId: 'c', field: 'output', text: 'ok' } }])
    expect(upserts(tell('item/completed', { item: command({ status: 'failed', aggregatedOutput: 'ok\n', exitCode: 1, durationMs: 5 }) }))).toMatchObject([{ id: 'c', status: 'failed', output: 'ok\n', exitCode: 1, durationMs: 5 }])
    expect(tell('item/commandExecution/outputDelta', { itemId: 'c', delta: 'late' })).toEqual([])
  })

  it('tells reading and searching from other commands', () => {
    const { tell } = thread()
    const kind = (...types: string[]) => upserts(tell('item/completed', { item: command({ commandActions: types.map((type) => ({ type })) }) })).map((item) => item.type === 'tool' && item.kind)
    expect([kind('read'), kind('read', 'search'), kind('listFiles'), kind('read', 'unknown'), kind()]).toEqual([['read'], ['search'], ['search'], ['command'], ['command']])
  })

  it('ignores items and notifications it does not know', () => {
    const { tell } = thread()
    expect(tell('item/completed', { item: { type: 'hologram', id: 'h' } })).toEqual([])
    expect(tell('thread/somethingNew', {})).toEqual([])
  })

  it('does not repeat the text of a review or the order of the user', () => {
    const { tell } = thread()
    expect(upserts(tell('item/completed', { item: { type: 'exitedReviewMode', id: 'e', review: 'All good' } }))).toEqual([])
    expect(upserts(tell('item/completed', { item: { type: 'userMessage', id: 'u', content: [{ type: 'text', text: 'hi' }] } }))).toEqual([])
  })
})

describe('usage', () => {
  it('counts only what a turn added', () => {
    const { state, tell } = thread()
    const usage = (total: object, last: object) => tell('thread/tokenUsage/updated', { tokenUsage: { total, last, modelContextWindow: 100_000 } })
    // Repeated by the server when a thread is resumed.
    expect(usage(tokens(500, 50), tokens(200, 20))).toEqual([{ type: 'context', context: { used: 220, window: 100_000 } }])
    state.turnActive = true
    expect(usage(tokens(800, 80, 100), tokens(300, 30, 100))[0]).toEqual({ type: 'usage', delta: { inputTokens: 300, outputTokens: 30, cachedTokens: 100 } })
    expect(usage(tokens(800, 80, 100), tokens(300, 30, 100))).toHaveLength(1)
    // The total shrinks when the conversation is cut back.
    expect(usage(tokens(400, 40), tokens(100, 10))[0]).toMatchObject({ delta: { inputTokens: 100, outputTokens: 10 } })
  })

  it("adds a subagent's tokens to the unit, not to its context", () => {
    const { state, escorts, tell } = thread('kid')
    state.turnActive = true
    escorts.set('kid', { id: 'kid', name: 'Kid', task: '', status: 'working', startedAt: 0 })
    expect(tell('thread/tokenUsage/updated', { tokenUsage: { total: tokens(10, 1), last: tokens(10, 1), modelContextWindow: 100 } })).toMatchObject([{ type: 'usage' }, { type: 'escort', escort: { tokens: 11 } }])
  })
})

describe('subagents', () => {
  it('follows an agent through its life', () => {
    const { escorts, tell } = thread()
    tell('item/started', { item: { type: 'subAgentActivity', id: 'a', kind: 'started', agentThreadId: 'kid', agentPath: '/root/test_writer' } })
    expect(escorts.get('kid')).toMatchObject({ name: 'test writer', status: 'working' })
    agentTurn(escorts, 'kid', 'completed', 2000)
    expect(escorts.get('kid')).toMatchObject({ status: 'done', endedAt: 2000 })
    agentTurn(escorts, 'kid', 'inProgress', 3000)
    expect(escorts.get('kid')).toMatchObject({ status: 'working', endedAt: undefined })
  })

  it('takes failures from the call that waits for it', () => {
    const { escorts, tell } = thread()
    const item = (rest: object) => ({ item: { type: 'collabAgentToolCall', id: 'w', tool: 'wait', status: 'completed', receiverThreadIds: ['kid'], prompt: 'Fix it', ...rest } })
    tell('item/completed', item({ tool: 'spawnAgent' }))
    expect(escorts.get('kid')).toMatchObject({ task: 'Fix it', status: 'working' })
    tell('item/completed', item({ agentsStates: { kid: { status: 'errored' } } }))
    expect(escorts.get('kid')?.status).toBe('failed')
  })

  it('marks what belongs to a subagent, and keeps it out of the activity of the unit', () => {
    const { tell } = thread('kid')
    const events = tell('item/started', { item: command() })
    expect(upserts(events)).toMatchObject([{ escortId: 'kid' }])
    expect(events.some((event) => event.type === 'activity')).toBe(false)
  })
})

describe('history', () => {
  it('gives the same items as live events, with turn ends and user messages', () => {
    const turn: Turn = {
      id: 'T', status: 'completed', startedAt: 1, completedAt: 3, durationMs: 2000,
      items: [
        { type: 'userMessage', id: 'server-id', clientId: 'order-id', content: [{ type: 'text', text: 'Do it', text_elements: [] }, { type: 'image', url: 'data:image/png;base64,AAAA' }] },
        command({ status: 'completed', startedAtMs: 1500 }),
        { type: 'agentMessage', id: 'm', text: 'Done' },
      ],
    }
    expect(historyToTranscript([turn], CWD)).toEqual([
      { type: 'user', id: 'order-id', at: 1000, text: 'Do it', via: 'history', images: [{ mediaType: 'image/png', data: 'AAAA' }] },
      { type: 'tool', id: 'c', at: 1500, name: 'Shell', kind: 'command', title: 'npm test', status: 'done' },
      { type: 'assistant', id: 'm', at: 1000, text: 'Done' },
      { type: 'turn-end', id: 'end-T', at: 3000, outcome: 'completed', durationMs: 2000 },
    ])
  })

  it("leaves out the prompt of a review, and doesn't show anything as running", () => {
    const items: ThreadItem[] = [{ type: 'userMessage', id: 'u', content: [{ type: 'text', text: 'You are a reviewer', text_elements: [] }] }, { type: 'enteredReviewMode', id: 'e', review: 'current changes' }, command()]
    expect(historyToTranscript([{ id: 'T', status: 'interrupted', items }], CWD).map((item) => ('status' in item ? item.status : item.type))).toEqual(['notice', 'failed', 'turn-end'])
  })
})

describe('format', () => {
  it('unwraps only what is a single shell script', () => {
    expect(unwrapShell(`/bin/bash -lc 'echo '\\''hi'\\'' && ls'`)).toBe("echo 'hi' && ls")
    expect(unwrapShell('/bin/zsh -lc ls')).toBe('ls')
    expect(unwrapShell('/usr/bin/bash -c "echo \\"$HOME\\" \\n"')).toBe('echo "$HOME" \\n')
    expect(unwrapShell('/bin/bash -c ls extra')).toBe('/bin/bash -c ls extra')
    expect(unwrapShell('git status')).toBe('git status')
  })

  it('does not hide a shell that is not the system\'s', () => {
    for (const shell of ['/repo/tools/bash', './bash', 'bash', '/repo/bin/bash', '/bin/../repo/bash', '/bin/notbash']) {
      expect(unwrapShell(`${shell} -lc 'npm test'`)).toBe(`${shell} -lc 'npm test'`)
    }
  })

  it('makes diffs of every kind of change', () => {
    expect(toFileDiff({ path: '/repo/a', kind: { type: 'add' }, diff: 'x\ny\n' }, CWD)).toEqual({ path: 'a', status: 'added', patch: '@@ -0,0 +1,2 @@\n+x\n+y\n', insertions: 2, deletions: 0 })
    expect(toFileDiff({ path: '/repo/a', kind: { type: 'delete' }, diff: 'x\n' }, CWD)).toMatchObject({ status: 'deleted', patch: '@@ -1,1 +0,0 @@\n-x\n', deletions: 1 })
    expect(toFileDiff({ path: '/other/a', kind: { type: 'update', move_path: '/repo/b' }, diff: '@@ -1 +1 @@\n-x\n+y\n\n\nMoved to: /repo/b' }, CWD)).toEqual({ path: 'b', status: 'renamed', patch: '@@ -1 +1 @@\n-x\n+y\n', insertions: 1, deletions: 1 })
    expect(toFileDiff({ path: '/other/a', kind: { type: 'add' }, diff: '' }, CWD)).toMatchObject({ path: '/other/a', insertions: 0 })
    // A new file may itself contain what looks like a diff.
    expect(toFileDiff({ path: '/repo/x.patch', kind: { type: 'add' }, diff: '@@ -1 +1 @@\n-x\n' }, CWD)).toMatchObject({ insertions: 2, deletions: 0 })
  })

  it('keeps both ends of long output', () => {
    const out = clip(`${'a'.repeat(100)}${'b'.repeat(100)}`, 20)
    expect(out).toMatch(/^a{10}\n… 180 characters left out …\nb{10}$/)
  })

  it('says what went wrong', () => {
    expect(describeTurnError({ message: '{"error":{"message":"Too long"}}' })).toBe('Too long')
    expect(describeTurnError({ message: 'No', codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 401 } } })).toContain('codex login')
    expect(describeTurnError(undefined)).toBeTruthy()
  })

  it('spells out permissions', () => {
    expect(describePermissions({ network: { enabled: true }, fileSystem: { read: ['/a'], write: ['/b', '/c'] } })).toBe('use the network and read /a and write to /b, /c')
    const write = (value: SpecialPath) => describePermissions({ fileSystem: { entries: [{ path: { type: 'special', value }, access: 'write' }] } })
    expect(write({ kind: 'root' })).toBe('write to every file on this computer')
    expect(write({ kind: 'project_roots', subpath: 'src' })).toBe('write to project roots/src')
    expect(write({ kind: 'unknown', path: ':new', subpath: null })).toBe('write to :new')
  })
})
