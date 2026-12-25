import type {
  SDKAPIRetryMessage, SDKAssistantMessage, SDKMessage, SDKPartialAssistantMessage, SDKRateLimitInfo, SDKResultMessage,
  SDKSystemMessage, SDKTaskNotificationMessage, SDKTaskProgressMessage, SDKTaskStartedMessage, SDKTaskUpdatedMessage, SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk'
import type { EngineEvent } from '@shared/engine'
import type { EngineFeatures, Escort, FileDiff, Stance, Todo, TranscriptItem } from '@shared/types'
import { excerpt } from '@shared/util'
import { describeApiError } from './errors'
import { stanceOf } from './stance'
import { applyTodoTool } from './todos'
import {
  appliedDiffs, clipInput, contentText, isHousekeeping, isRecord, proposedDiffs, str, toolActivity, toolKind, toolOutput, toolTitle, type ToolInput,
} from './tools'
import { contextTokens, UsageMeter, type ApiUsage } from './usage'

type ToolItem = Extract<TranscriptItem, { type: 'tool' }>
type TextItem = Extract<TranscriptItem, { type: 'assistant' | 'thinking' }>
type Limit = NonNullable<EngineFeatures['limits']>[number]
type SystemMessage<S extends string> = Extract<SDKMessage, { type: 'system'; subtype: S }>

interface Call {
  name: string
  input: ToolInput
  startedAt: number
  escortId?: string
  /** Undefined for calls that have no tool item of their own: todos, plans. */
  item?: ToolItem
}

interface Task {
  escort: Escort
  background: boolean
}

/** Stream events of one reply. Blocks are matched to the finished messages by type and order. */
interface Stream {
  messageId: string
  counts: { text: number; thinking: number }
  blocks: Map<number, { type: 'text' | 'thinking'; id: string }>
}

export interface TranslatorOptions {
  cwd: string
  now?: () => number
  usage?: UsageMeter
  todos?: Todo[]
  /** The option id for a full model name, so that a model is called the same everywhere. */
  modelOption?: (model: string) => string
}

const LIMIT_LABELS: Record<string, string> = {
  five_hour: '5-hour limit',
  seven_day: 'Weekly limit',
  seven_day_opus: 'Weekly Opus limit',
  seven_day_sonnet: 'Weekly Sonnet limit',
  seven_day_overage_included: 'Weekly limit',
  overage: 'Extra usage',
}

const TASK_NAMES: Record<string, string> = { local_bash: 'Background command', local_workflow: 'Workflow', mcp_task: 'MCP task' }

const INTERRUPTED = '[Request interrupted by user'
const REFUSED = /^(The user (doesn't want to proceed|denied this action|wants to keep planning|did not pick|chose not to answer))/

/**
 * Turns the messages of one Claude Code process into engine events. No process, clock or file access of its
 * own, so recorded streams can be replayed through it. Where turns begin and end is TurnTracker's business.
 */
export class Translator {
  readonly limits = new Map<string, Limit>()
  todos: Todo[]

  private readonly cwd: string
  private readonly now: () => number
  private readonly usage: UsageMeter
  private readonly modelOption: (model: string) => string

  private sessionId: string | undefined
  private model: string | undefined
  private stance: Stance | undefined
  private window: number | undefined
  private activity = ''
  private turnNumber = 0
  /** What the API reported wrong in this turn, if anything. */
  private apiError: string | undefined

  private stream: Stream | undefined
  private readonly seenBlocks = new Map<string, { text: number; thinking: number }>()
  private readonly openText = new Map<string, TextItem>()
  private readonly calls = new Map<string, Call>()
  private readonly denied = new Set<string>()
  private readonly tasks = new Map<string, Task>()
  /** Foreground commands Claude Code tracks as tasks. They only matter once moved to the background. */
  private readonly foreground = new Map<string, SDKTaskStartedMessage>()
  private readonly taskOfCall = new Map<string, string>()
  private readonly warned = new Set<string>()

  constructor(options: TranslatorOptions) {
    this.cwd = options.cwd
    this.now = options.now ?? Date.now
    this.usage = options.usage ?? new UsageMeter(true)
    this.todos = options.todos ?? []
    this.modelOption = options.modelOption ?? ((model) => model)
  }

  /* --------------------------------------------------------- questions */

  get error(): string | undefined {
    return this.apiError
  }

  get runningTasks(): Escort[] {
    return [...this.tasks.values()].filter((task) => task.escort.status === 'working').map((task) => task.escort)
  }

  /** Commands and subagents the main thread waits for, by tool call. */
  get waitingFor(): string[] {
    return [...this.calls].filter(([, call]) => !call.escortId && (call.item?.kind === 'command' || call.item?.kind === 'agent')).map(([id]) => id)
  }

  /* ------------------------------------------------- told by the session */

  /** The app denied a call, so its failure is not shown as something that went wrong. */
  markDenied(toolUseId: string): void {
    this.denied.add(toolUseId)
  }

  setWindow(window: number): void {
    this.window = window
  }

  /** The user changed these, so the engine reporting them back is no news. */
  configured(patch: { model?: string | undefined; stance?: Stance }): void {
    if ('model' in patch) this.model = undefined
    if (patch.stance) this.stance = patch.stance
  }

  turnStarted(): void {
    this.turnNumber++
    this.apiError = undefined
  }

  /** Settles what the turn left open. `over` when the whole process is gone, and background work with it. */
  settle(over = false): EngineEvent[] {
    const events: EngineEvent[] = []
    for (const item of this.openText.values()) events.push(upsert({ ...item, streaming: false }))
    this.openText.clear()
    this.stream = undefined
    this.seenBlocks.clear()

    for (const [id, call] of this.calls) {
      const task = this.tasks.get(call.escortId ?? '')
      if (!over && task?.background && task.escort.status === 'working') continue
      this.calls.delete(id)
      if (call.item) events.push(upsert({ ...call.item, status: 'failed', output: call.item.output ?? 'Stopped before it finished.', durationMs: this.now() - call.startedAt }))
    }
    this.foreground.clear()
    for (const task of this.tasks.values()) {
      if (task.escort.status === 'working' && (over || !task.background)) events.push(...this.endTask(task, 'stopped'))
    }
    events.push(...this.setActivity(''))
    return events
  }

  /* ---------------------------------------------------------- messages */

  translate(message: SDKMessage): EngineEvent[] {
    switch (message.type) {
      case 'stream_event': return this.partial(message)
      case 'assistant': return this.assistant(message)
      case 'user': return this.user(message)
      case 'result': return this.result(message)
      case 'system': return this.system(message)
      case 'rate_limit_event': return this.rateLimit(message.rate_limit_info)
      case 'prompt_suggestion': return [{ type: 'suggestion', text: message.suggestion }]
      case 'tool_progress': return this.toolProgress(message.tool_use_id, message.elapsed_time_seconds)
      case 'auth_status': return message.error ? [this.notice(message.uuid, 'error', describeApiError('authentication_failed', message.error))] : []
      case 'conversation_reset': return this.conversationReset(message.uuid)
      default: return []
    }
  }

  private system(message: Extract<SDKMessage, { type: 'system' }>): EngineEvent[] {
    switch (message.subtype) {
      case 'init': return this.init(message)
      case 'status': return this.status(message)
      case 'compact_boundary': return this.compacted(message)
      case 'task_started': return this.taskStarted(message)
      case 'task_progress': return this.taskProgress(message)
      case 'task_updated': return this.taskUpdated(message)
      case 'task_notification': return this.taskEnded(message)
      case 'api_retry': return this.retry(message)
      case 'permission_denied':
        this.denied.add(message.tool_use_id)
        return []
      case 'local_command_output':
        return message.content.trim() ? [upsert({ id: message.uuid, at: this.now(), type: 'assistant', text: message.content })] : []
      case 'informational':
        return message.level === 'info' ? [] : [this.notice(message.uuid, message.level === 'warning' ? 'warning' : 'info', message.content)]
      case 'notification':
        return message.priority === 'high' || message.priority === 'immediate' ? [this.notice(message.uuid, 'info', message.text)] : []
      case 'model_refusal_fallback':
      case 'model_refusal_no_fallback':
        return [this.notice(message.uuid, 'warning', message.content)]
      case 'hook_response':
        if (message.outcome !== 'error') return []
        return [this.notice(message.uuid, 'warning', `Hook ${message.hook_name} failed${message.stderr.trim() ? `: ${excerpt(message.stderr, 300)}` : '.'}`)]
      case 'session_writes_lost':
        return [this.notice(message.uuid, 'error', 'The disk is full, so Claude Code could not save part of this conversation.')]
      default:
        return []
    }
  }

  private init(message: SDKSystemMessage): EngineEvent[] {
    const events: EngineEvent[] = []
    const model = this.modelOption(message.model)
    if (message.session_id !== this.sessionId) {
      this.sessionId = message.session_id
      events.push({ type: 'session', sessionId: message.session_id, model: message.model })
    }
    if (this.model !== undefined && this.model !== model) events.push({ type: 'config', patch: { model } })
    this.model = model
    events.push(...this.mode(message.permissionMode))
    for (const error of message.plugin_errors ?? []) {
      const text = `Plugin ${error.plugin}: ${error.message}`
      if (this.warned.has(text)) continue
      this.warned.add(text)
      events.push(this.notice(`plugin-error:${this.warned.size}`, 'warning', text))
    }
    events.push(...this.setActivity('Thinking'))
    return events
  }

  private mode(mode: SDKSystemMessage['permissionMode']): EngineEvent[] {
    const stance = stanceOf(mode)
    if (stance === this.stance) return []
    this.stance = stance
    return [{ type: 'config', patch: { stance } }]
  }

  private status(message: SystemMessage<'status'>): EngineEvent[] {
    const events = message.permissionMode ? this.mode(message.permissionMode) : []
    if (message.status === 'compacting') events.push(...this.setActivity('Compacting the conversation'))
    if (message.compact_result === 'failed') {
      events.push(this.notice(message.uuid, 'warning', `Could not compact the conversation${message.compact_error ? `: ${message.compact_error}` : '.'}`))
    }
    return events
  }

  private compacted(message: SystemMessage<'compact_boundary'>): EngineEvent[] {
    const { pre_tokens: before, post_tokens: after } = message.compact_metadata
    const text = after === undefined ? `${tokens(before)} tokens before` : `${tokens(before)} → ${tokens(after)} tokens`
    const events: EngineEvent[] = [upsert({ id: message.uuid, at: this.now(), type: 'compaction', text })]
    if (after !== undefined && this.window) events.push({ type: 'context', context: { used: after, window: this.window } })
    return events
  }

  private conversationReset(id: string): EngineEvent[] {
    this.usage.reset()
    this.todos = []
    return [this.notice(id, 'info', 'Started a new conversation. Claude no longer sees what is above.'), { type: 'todos', todos: [] }]
  }

  /* -------------------------------------------------------- text blocks */

  private partial(message: SDKPartialAssistantMessage): EngineEvent[] {
    // Subagents are only reported in finished messages.
    if (message.parent_tool_use_id) return []
    const { event } = message
    switch (event.type) {
      case 'message_start':
        this.stream = { messageId: event.message.id, counts: { text: 0, thinking: 0 }, blocks: new Map() }
        return []
      case 'content_block_start': {
        const block = event.content_block
        if (block.type === 'tool_use') return isHousekeeping(block.name) ? [] : this.setActivity(preparing(block.name))
        if (!this.stream || (block.type !== 'text' && block.type !== 'thinking')) return []
        const id = textId(this.stream.messageId, block.type, this.stream.counts[block.type]++)
        this.stream.blocks.set(event.index, { type: block.type, id })
        return this.setActivity(block.type === 'text' ? 'Writing a reply' : 'Thinking')
      }
      case 'content_block_delta': {
        const { delta } = event
        const text = delta.type === 'text_delta' ? delta.text : delta.type === 'thinking_delta' ? delta.thinking : ''
        const block = this.stream?.blocks.get(event.index)
        return block && text ? this.appendText(block, text) : []
      }
      case 'message_delta':
        return this.messageUsage(event.usage)
      default:
        return []
    }
  }

  private appendText({ id, type }: { id: string; type: 'text' | 'thinking' }, text: string): EngineEvent[] {
    const open = this.openText.get(id)
    if (open) {
      open.text += text
      return [{ type: 'transcript', op: { op: 'append', itemId: id, field: 'text', text } }]
    }
    const item: TextItem = { id, at: this.now(), type: type === 'text' ? 'assistant' : 'thinking', text, streaming: true }
    this.openText.set(id, item)
    // A copy: the item kept here grows with each delta.
    return [upsert({ ...item })]
  }

  private messageUsage(usage: ApiUsage): EngineEvent[] {
    const events: EngineEvent[] = []
    const delta = this.usage.message(usage)
    if (delta) events.push({ type: 'usage', delta })
    const used = contextTokens(usage)
    if (used > 0 && this.window) events.push({ type: 'context', context: { used, window: this.window } })
    return events
  }

  private assistant(message: SDKAssistantMessage): EngineEvent[] {
    const escortId = this.escortFor(message)
    const { id: messageId, model, content } = message.message
    if (message.error) {
      const text = describeApiError(message.error, contentText(content))
      if (escortId) return [this.notice(message.uuid, 'error', text, escortId)]
      // Usually the reason the turn fails, and reported with its end. Only a notice if the turn goes well after all.
      this.apiError = text
      return []
    }
    const synthetic = model === '<synthetic>'
    if (synthetic && contentText(content).trim() === 'No response requested.') return []

    const events: EngineEvent[] = []
    for (const block of content) {
      if (block.type === 'text' || block.type === 'thinking') {
        const text = block.type === 'text' ? block.text : block.thinking
        const seen = this.seenBlocks.get(messageId) ?? { text: 0, thinking: 0 }
        this.seenBlocks.set(messageId, seen)
        const id = textId(messageId, block.type, seen[block.type]++)
        const open = this.openText.get(id)
        this.openText.delete(id)
        if (!text.trim() && !open) continue
        events.push(upsert({ id, at: open?.at ?? this.now(), escortId, type: block.type === 'text' ? 'assistant' : 'thinking', text, streaming: false }))
      } else if (block.type === 'tool_use' || block.type === 'server_tool_use' || block.type === 'mcp_tool_use') {
        events.push(...this.startCall(block.id, block.name, isRecord(block.input) ? block.input : {}, escortId))
      }
    }
    return events
  }

  /* -------------------------------------------------------------- tools */

  private startCall(id: string, name: string, input: ToolInput, escortId: string | undefined): EngineEvent[] {
    const at = this.now()
    const call: Call = { name, input, startedAt: at, escortId }
    this.calls.set(id, call)
    if (isHousekeeping(name)) return []
    if (name === 'ExitPlanMode') {
      const plan = str(input.plan)
      return plan ? [upsert({ id, at, escortId, type: 'plan', text: plan })] : []
    }
    call.item = { id, at, escortId, type: 'tool', name, kind: toolKind(name), title: toolTitle(name, input, this.cwd), status: 'running', input: clipInput(input) }
    const activity = toolActivity(name, input, this.cwd)
    return [upsert(call.item), ...(escortId ? this.escortActivity(escortId, activity) : this.setActivity(activity))]
  }

  private user(message: SDKUserMessage): EngineEvent[] {
    const events: EngineEvent[] = []
    const { content } = message.message
    if (Array.isArray(content)) {
      const decisions = refusals(message)
      for (const block of content) {
        if (block.type !== 'tool_result') continue
        if (decisions.has(block.tool_use_id)) this.denied.add(block.tool_use_id)
        events.push(...this.endCall(block.tool_use_id, block.content, block.is_error === true, message.tool_use_result))
      }
    }
    // Everything else Claude Code adds to the conversation is written for the model, except messages others sent.
    const origin = message.origin
    if (origin?.kind === 'peer' || origin?.kind === 'channel') {
      const from = origin.kind === 'peer' ? (origin.name ?? origin.from) : origin.server
      const text = (origin.kind === 'peer' ? origin.body : undefined) ?? contentText(content)
      events.push(this.notice(message.uuid ?? `from:${this.now()}`, 'info', `Message from ${from}: ${text}`))
    }
    return events
  }

  private endCall(id: string, content: unknown, failed: boolean, structured: unknown): EngineEvent[] {
    const call = this.calls.get(id)
    if (!call) return []
    this.calls.delete(id)
    this.foreground.delete(this.taskOfCall.get(id) ?? '')

    const events: EngineEvent[] = []
    // TodoWrite in a subagent writes that subagent's own list.
    if (!failed && !(call.escortId && call.name === 'TodoWrite')) {
      const todos = applyTodoTool(this.todos, call.name, call.input, content, structured)
      if (todos) {
        this.todos = todos
        events.push({ type: 'todos', todos })
      }
    }
    if (!call.item) return events
    const { text, exitCode } = toolOutput(call.name, content, structured)
    const status = !failed ? 'done' : this.denied.delete(id) || REFUSED.test(contentText(content)) ? 'denied' : 'failed'
    const diffs: FileDiff[] | undefined = failed ? undefined
      : (appliedDiffs(structured, this.cwd) ?? (call.item.kind === 'edit' ? proposedDiffs(call.name, call.input, this.cwd, undefined) : undefined))
    events.push(upsert({ ...call.item, status, output: text || undefined, exitCode, diffs, durationMs: this.now() - call.startedAt }))
    if (!call.escortId) events.push(...this.setActivity('Thinking'))
    return events
  }

  /** Repeats the activity with the time, which also shows that a slow command is not a stuck one. */
  private toolProgress(id: string, seconds: number): EngineEvent[] {
    const call = this.calls.get(id)
    if (!call?.item || call.escortId) return []
    const time = seconds < 60 ? `${Math.round(seconds)}s` : `${Math.floor(seconds / 60)}m ${Math.round(seconds % 60)}s`
    return this.setActivity(`${toolActivity(call.name, call.input, this.cwd)} (${time})`)
  }

  /* ------------------------------------------------ subagents and tasks */

  private escortFor(message: { agent_id?: string; parent_tool_use_id: string | null }): string | undefined {
    if (message.agent_id) return message.agent_id
    if (!message.parent_tool_use_id) return undefined
    return this.taskOfCall.get(message.parent_tool_use_id) ?? message.parent_tool_use_id
  }

  private taskStarted(message: SDKTaskStartedMessage): EngineEvent[] {
    if (message.tool_use_id) this.taskOfCall.set(message.tool_use_id, message.task_id)
    if (message.ambient || message.skip_transcript) return []
    const agent = message.task_type === 'local_agent' || message.subagent_type !== undefined
    if (!agent) {
      // A command a subagent runs shows as that subagent's work.
      if (message.parent_task_id) return []
      if (message.task_type === 'local_bash' && !message.is_backgrounded) {
        this.foreground.set(message.task_id, message)
        return []
      }
    }
    return this.addTask(message, message.is_backgrounded ?? !agent)
  }

  private addTask(message: SDKTaskStartedMessage, background: boolean): EngineEvent[] {
    const known = this.tasks.get(message.task_id)
    const call = message.tool_use_id ? this.calls.get(message.tool_use_id) : undefined
    const escort: Escort = {
      id: message.task_id,
      name: known?.escort.name ?? str(call?.input.name) ?? message.workflow_name ?? message.subagent_type ?? TASK_NAMES[message.task_type ?? ''] ?? 'Background task',
      task: message.description || known?.escort.task || '',
      status: 'working',
      tokens: known?.escort.tokens,
      startedAt: known?.escort.startedAt ?? this.now(),
    }
    this.tasks.set(message.task_id, { escort, background })
    return [{ type: 'escort', escort }, { type: 'features-changed' }]
  }

  private updateTask(task: Task, patch: Partial<Escort>): EngineEvent[] {
    task.escort = { ...task.escort, ...patch }
    return [{ type: 'escort', escort: task.escort }]
  }

  private escortActivity(id: string, activity: string): EngineEvent[] {
    const task = this.tasks.get(id)
    return task?.escort.status === 'working' && task.escort.activity !== activity ? this.updateTask(task, { activity }) : []
  }

  private taskProgress(message: SDKTaskProgressMessage): EngineEvent[] {
    const task = this.tasks.get(message.task_id)
    if (task?.escort.status !== 'working') return []
    return this.updateTask(task, { activity: message.summary ?? message.description, tokens: message.usage.total_tokens })
  }

  private taskUpdated(message: SDKTaskUpdatedMessage): EngineEvent[] {
    const { patch } = message
    const events: EngineEvent[] = []
    const moved = this.foreground.get(message.task_id)
    if (moved && patch.is_backgrounded) {
      this.foreground.delete(message.task_id)
      events.push(...this.addTask(moved, true))
    }
    const task = this.tasks.get(message.task_id)
    if (!task) return events
    if (patch.is_backgrounded !== undefined) task.background = patch.is_backgrounded
    if (patch.description && patch.description !== task.escort.task) events.push(...this.updateTask(task, { task: patch.description }))
    if (patch.status === 'completed') events.push(...this.endTask(task, 'done'))
    else if (patch.status === 'failed') events.push(...this.endTask(task, 'failed', patch.error))
    else if (patch.status === 'killed') events.push(...this.endTask(task, 'stopped'))
    return events
  }

  private taskEnded(message: SDKTaskNotificationMessage): EngineEvent[] {
    this.foreground.delete(message.task_id)
    const task = this.tasks.get(message.task_id)
    if (!task) return []
    const status = message.status === 'completed' ? 'done' : message.status
    // Usually follows a task_updated that ended it already, but only this one has the final token count.
    const tokens = message.usage?.total_tokens ?? task.escort.tokens
    if (task.escort.status !== 'working') return tokens === task.escort.tokens ? [] : this.updateTask(task, { tokens })
    task.escort = { ...task.escort, tokens }
    return this.endTask(task, status)
  }

  private endTask(task: Task, status: Escort['status'], activity?: string): EngineEvent[] {
    if (task.escort.status !== 'working') return []
    return [...this.updateTask(task, { status, activity, endedAt: this.now() }), { type: 'features-changed' }]
  }

  /* ------------------------------------------------------ limits, errors */

  private result(message: SDKResultMessage): EngineEvent[] {
    const events: EngineEvent[] = []
    const delta = this.usage.result(message.modelUsage, message.total_cost_usd)
    if (delta) events.push({ type: 'usage', delta })
    if (this.apiError && !message.is_error) events.push(this.notice(message.uuid, 'warning', this.apiError))
    return events
  }

  private retry(message: SDKAPIRetryMessage): EngineEvent[] {
    const reason = message.usage_limit
      ? `Usage limit reached. It resets ${new Date(message.usage_limit.resets_at * 1000).toLocaleString()}`
      : message.error === 'overloaded' ? 'Claude is overloaded'
        : message.error === 'rate_limit' ? 'Too many requests'
          : message.error_status === null ? 'No connection to Claude' : `Claude answered with an error (${message.error_status})`
    const text = `${reason}. Trying again in ${duration(message.retry_delay_ms)} (attempt ${message.attempt} of ${message.max_retries}).`
    // One notice per turn that counts up, rather than a line for each attempt.
    return [this.notice(`retry:${message.session_id}:${this.turnNumber}`, 'warning', text), ...this.setActivity('Waiting to try again')]
  }

  private rateLimit(info: SDKRateLimitInfo): EngineEvent[] {
    const events: EngineEvent[] = []
    const type = info.rateLimitType
    const label = LIMIT_LABELS[type ?? ''] ?? 'Usage limit'
    const resetsAt = info.resetsAt === undefined ? undefined : info.resetsAt * 1000
    const used = info.utilization ?? windowUse(info, type)
    if (type && used !== undefined) {
      const usedPercent = Math.round(used * 100)
      const before = this.limits.get(type)
      this.limits.set(type, { label, usedPercent, resetsAt })
      if (before?.usedPercent !== usedPercent) events.push({ type: 'features-changed' })
    }
    const key = `${type}:${info.status}:${info.resetsAt}`
    if (info.status !== 'allowed' && !this.warned.has(key)) {
      this.warned.add(key)
      const resets = resetsAt === undefined ? '' : ` It resets ${new Date(resetsAt).toLocaleString()}.`
      const text = info.status === 'rejected' ? `${label} reached.${resets}` : `Close to the ${label.toLowerCase()}.${resets}`
      events.push(this.notice(`limit:${key}`, info.status === 'rejected' ? 'error' : 'warning', text))
    }
    return events
  }

  private notice(id: string, level: 'info' | 'warning' | 'error', text: string, escortId?: string): EngineEvent {
    return upsert({ id, at: this.now(), escortId, type: 'notice', level, text })
  }

  private setActivity(text: string): EngineEvent[] {
    if (text === this.activity) return []
    this.activity = text
    return [{ type: 'activity', text }]
  }
}

/* ------------------------------------------------------------------ shared */

/** The same for a block while it streams, once it is finished, and when read back from disk. */
export function textId(messageId: string, type: 'text' | 'thinking', index: number): string {
  return `${messageId}:${type}:${index}`
}

export const isInterruptMarker = (text: string): boolean => text.startsWith(INTERRUPTED)

/** Calls the user or a rule refused, which the message says beside the tool results. Not in the SDK's types. */
function refusals(message: object): Set<string> {
  const meta: unknown = 'tool_result_meta' in message ? message.tool_result_meta : undefined
  if (!Array.isArray(meta)) return new Set()
  return new Set(meta.filter(isRecord)
    .filter((entry) => isRecord(entry.permission_decision) && entry.permission_decision.decision === 'reject')
    .map((entry) => String(entry.id)))
}

/** While a limit is far away, its use is only given per window, in a field the SDK's types leave out. */
function windowUse(info: SDKRateLimitInfo, type: string | undefined): number | undefined {
  const windows: unknown = 'unifiedWindows' in info ? info.unifiedWindows : undefined
  const window = type && isRecord(windows) ? windows[type] : undefined
  return isRecord(window) && typeof window.utilization === 'number' ? window.utilization : undefined
}

function upsert(item: TranscriptItem): EngineEvent {
  return { type: 'transcript', op: { op: 'upsert', item } }
}

function preparing(tool: string): string {
  switch (toolKind(tool)) {
    case 'edit': return 'Writing an edit'
    case 'command': return 'Writing a command'
    default: return tool === 'ExitPlanMode' ? 'Finishing the plan' : 'Thinking'
  }
}

export function tokens(count: number): string {
  if (count < 1000) return String(count)
  const thousands = count / 1000
  return thousands < 1000 ? `${thousands < 10 ? thousands.toFixed(1) : Math.round(thousands)}k` : `${(thousands / 1000).toFixed(1)}M`
}

function duration(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000))
  return seconds < 90 ? `${seconds}s` : `${Math.round(seconds / 60)} min`
}
