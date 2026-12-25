import type { SessionMessage } from '@anthropic-ai/claude-agent-sdk'
import { describe, expect, it } from 'vitest'
import { readHistory, readUserText, toMarkdown } from './history'

let next = 0
const stored = (type: 'user' | 'assistant', content: unknown, extra: object = {}): SessionMessage => {
  const n = ++next
  return {
    type, uuid: `u${n}`, session_id: 's', parent_tool_use_id: null, timestamp: new Date(1000 * n).toISOString(),
    message: { role: type, id: `m${n}`, content }, ...extra,
  } as unknown as SessionMessage
}

describe('reading a stored conversation', () => {
  it('gives the items a live session would have shown', () => {
    const { items, todos } = readHistory([
      stored('user', 'Fix it'),
      stored('assistant', [{ type: 'thinking', thinking: 'hm' }, { type: 'text', text: 'On it.' }]),
      stored('assistant', [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }]),
      stored('user', [{ type: 'tool_result', tool_use_id: 't1', content: 'a.ts' }]),
      stored('assistant', [{ type: 'tool_use', id: 't2', name: 'TaskCreate', input: { subject: 'Test it' } }]),
      stored('user', [{ type: 'tool_result', tool_use_id: 't2', content: 'Task #1 created successfully: Test it' }]),
      stored('user', '[Request interrupted by user]'),
      stored('user', [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA' } }, { type: 'text', text: 'Like this' }]),
    ], '/p')
    expect(items).toMatchObject([
      { type: 'user', text: 'Fix it', via: 'history', at: 1000 },
      { type: 'thinking', id: 'm2:thinking:0' },
      { type: 'assistant', id: 'm2:text:0', text: 'On it.' },
      { type: 'tool', id: 't1', status: 'done', output: 'a.ts' },
      { type: 'user', text: 'Like this', images: [{ mediaType: 'image/png', data: 'AA' }] },
    ])
    expect(todos).toEqual([{ id: '1', text: 'Test it', status: 'pending' }])
    expect(toMarkdown(items, 'T')).toContain('## You\n\nFix it')
  })

  it('places the work of subagents by time and leaves out what was written for them', () => {
    const start = stored('assistant', [{ type: 'tool_use', id: 'a', name: 'Agent', input: { description: 'dig' } }])
    const messages = [stored('user', 'Go: dig', { parent_tool_use_id: 'a' }), stored('assistant', [{ type: 'text', text: 'found' }], { parent_tool_use_id: 'a' })]
    const end = stored('user', [{ type: 'tool_result', tool_use_id: 'a', content: 'done' }])
    const { items } = readHistory([start, end, stored('user', '<task-notification>x</task-notification>', { origin: { kind: 'task-notification' } })], '/p', [{ agentId: 'ag', messages }])
    expect(items.map((item) => [item.type, item.escortId])).toEqual([['tool', undefined], ['assistant', 'ag']])
  })

  it('tells typed text from what Claude Code stores in its place', () => {
    expect(readUserText('<command-name>/compact</command-name>\n<command-message>compact</command-message>\n<command-args>short</command-args>')).toEqual({ by: 'user', text: '/compact short' })
    expect(readUserText('<local-command-stdout>\u001b[2mCompacted\u001b[22m</local-command-stdout>')).toEqual({ by: 'output', text: 'Compacted' })
    expect(readUserText('<local-command-stdout></local-command-stdout>')).toBeUndefined()
    expect(readUserText('This session is being continued from a previous conversation that…')).toMatchObject({ by: 'summary' })
    expect(readUserText('<div> is broken')).toEqual({ by: 'user', text: '<div> is broken' })
  })
})
