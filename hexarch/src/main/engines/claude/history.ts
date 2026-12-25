import type { SDKAssistantMessage, SDKUserMessage, SessionMessage } from '@anthropic-ai/claude-agent-sdk'
import type { ImageInput, Todo, TranscriptItem } from '@shared/types'
import { contentText, isRecord } from './tools'
import { isInterruptMarker, Translator } from './translate'

const SUMMARY = 'This session is being continued from a previous conversation'
const IMAGE_TYPES = new Set<string>(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])

/** Fields the SDK returns but does not declare. */
interface Stored extends SessionMessage {
  timestamp?: string
  origin?: { kind: string }
}

function tag(text: string, name: string): string | undefined {
  return new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(text)?.[1]?.trim()
}

// eslint-disable-next-line no-control-regex
const withoutColors = (text: string): string => text.replace(/\u001b\[[0-9;]*m/g, '')

type Said =
  | { by: 'user' | 'output' | 'summary'; text: string }
  | undefined

/** What a stored user message was: typed, a command, a command's output, or something written for the model. */
export function readUserText(text: string): Said {
  const trimmed = text.trim()
  if (!trimmed || isInterruptMarker(trimmed)) return undefined
  const command = tag(trimmed, 'command-name')
  if (command) return { by: 'user', text: [command, tag(trimmed, 'command-args')].filter(Boolean).join(' ') }
  const shell = tag(trimmed, 'bash-input')
  if (shell) return { by: 'user', text: `!${shell}` }
  const output = tag(trimmed, 'local-command-stdout') ?? tag(trimmed, 'local-command-stderr') ?? tag(trimmed, 'bash-stdout')
  if (output !== undefined) return output ? { by: 'output', text: withoutColors(output) } : undefined
  if (/^<(task-notification|system-reminder|local-command-caveat)>/.test(trimmed)) return undefined
  if (trimmed.startsWith(SUMMARY)) return { by: 'summary', text: trimmed }
  return { by: 'user', text }
}

function images(content: unknown): ImageInput[] {
  if (!Array.isArray(content)) return []
  return content.filter(isRecord).flatMap((block): ImageInput[] => {
    const source = block.type === 'image' && isRecord(block.source) ? block.source : undefined
    if (typeof source?.data !== 'string' || typeof source.media_type !== 'string' || !IMAGE_TYPES.has(source.media_type)) return []
    return [{ mediaType: source.media_type as ImageInput['mediaType'], data: source.data }]
  })
}

const textOnly = (content: unknown): string =>
  Array.isArray(content) ? contentText(content.filter((block) => isRecord(block) && block.type === 'text')) : contentText(content)

export interface SubagentHistory {
  agentId: string
  messages: SessionMessage[]
}

interface Entry { message: Stored; agentId?: string; at: number }

function withTimes(messages: SessionMessage[], agentId?: string): Entry[] {
  let last = 0
  return messages.map((message: Stored) => {
    const parsed = message.timestamp ? Date.parse(message.timestamp) : NaN
    if (!Number.isNaN(parsed)) last = parsed
    return { message, agentId, at: last }
  })
}

/** Keeps the order of each conversation as stored and slots subagents in by time. */
function interleave(main: Entry[], subagents: Entry[]): Entry[] {
  const rest = [...subagents].sort((a, b) => a.at - b.at)
  const merged: Entry[] = []
  for (const entry of main) {
    while (rest[0] && rest[0].at < entry.at) merged.push(rest.shift()!)
    merged.push(entry)
  }
  return [...merged, ...rest]
}

/** A stored conversation as transcript items, made by the same code and with the same ids as live ones. */
export function readHistory(messages: SessionMessage[], cwd: string, subagents: SubagentHistory[] = []): { items: TranscriptItem[]; todos: Todo[] } {
  const items = new Map<string, TranscriptItem>()
  let at = 0
  const translator = new Translator({ cwd, now: () => at })
  const collect = (events: ReturnType<Translator['translate']>): void => {
    for (const event of events) if (event.type === 'transcript' && event.op.op === 'upsert') items.set(event.op.item.id, event.op.item)
  }

  const entries = interleave(withTimes(messages), subagents.flatMap((agent) => withTimes(agent.messages, agent.agentId)))
  for (const { message, agentId, at: time } of entries) {
    at = time
    if (!isRecord(message.message)) continue
    if (message.type === 'assistant') {
      collect(translator.translate({ ...message, agent_id: agentId, error: undefined } as unknown as SDKAssistantMessage))
      continue
    }
    if (message.type !== 'user') continue
    collect(translator.translate({ ...message, agent_id: agentId } as unknown as SDKUserMessage))
    // A subagent's user messages are its instructions, which the call that started it shows.
    if (agentId || message.parent_tool_use_id || (message.origin && message.origin.kind !== 'human')) continue

    const { content } = message.message
    const pictures = images(content)
    const said = readUserText(textOnly(content))
    if (said?.by === 'summary') items.set(message.uuid, { id: message.uuid, at, type: 'compaction', text: said.text })
    else if (said?.by === 'output') items.set(message.uuid, { id: message.uuid, at, type: 'assistant', text: said.text })
    else if (said || pictures.length > 0) {
      items.set(message.uuid, { id: message.uuid, at, type: 'user', text: said?.text ?? '', images: pictures.length > 0 ? pictures : undefined, via: 'history' })
    }
  }
  collect(translator.settle(true))
  return { items: [...items.values()], todos: translator.todos }
}

/** A transcript to read or share. */
export function toMarkdown(items: TranscriptItem[], title: string): string {
  const parts = [`# ${title}`]
  for (const item of items) {
    if (item.escortId) continue
    switch (item.type) {
      case 'user': parts.push(`## You\n\n${item.text}${item.images ? `\n\n_${item.images.length} image(s)_` : ''}`); break
      case 'assistant': parts.push(`## Claude\n\n${item.text}`); break
      case 'plan': parts.push(`## Plan\n\n${item.text}`); break
      case 'tool': parts.push(`- **${item.name}** ${item.title}${item.status === 'done' ? '' : ` _(${item.status})_`}`); break
      case 'compaction': parts.push('_The conversation was compacted here._'); break
      case 'notice': parts.push(`> ${item.text}`); break
    }
  }
  return parts.join('\n\n')
}
