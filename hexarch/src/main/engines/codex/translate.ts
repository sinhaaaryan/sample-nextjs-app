import type { EngineEvent } from '@shared/engine'
import type { Escort, ImageInput, ToolKind, TranscriptItem } from '@shared/types'
import { excerpt, reveal } from '@shared/util'
import { clip, describePermissions, displayPath, quoteWords, toFileDiff, unwrapShell } from './format'
import type { AgentStatus, AutoReview, ItemPayload, Notification, Thread, ThreadItem, TokenBreakdown, Turn, UserInput } from './protocol'

/**
 * Turns what the server says about a thread into engine events. Nothing here does I/O: everything that has
 * to be remembered between notifications is in the state objects, so it can all be tested with plain data.
 *
 * Turn boundaries and requests are left to the session, which has to keep them balanced across failures.
 */

export interface ThreadState {
  cwd: string
  /** Set for the thread of a subagent. */
  escortId?: string
  /** Items that have started and not completed. */
  running: Map<string, ThreadItem>
  /** Text streamed so far, by item. */
  streamed: Map<string, { type: 'assistant' | 'thinking' | 'plan'; text: string; at: number; source?: 'summary' | 'content' }>
  /** Characters of command output passed on, by item. */
  outputSize: Map<string, number>
  /** Running total the last usage delta was measured against. */
  total?: TokenBreakdown
  turnActive: boolean
  turnId?: string
  goal?: string
}

/** Shared by a unit's own thread and those of its subagents. */
export type Escorts = Map<string, Escort>

export function createThreadState(cwd: string, escortId?: string): ThreadState {
  return { cwd, escortId, running: new Map(), streamed: new Map(), outputSize: new Map(), turnActive: false }
}

export function translate(state: ThreadState, escorts: Escorts, note: Notification, now: number): EngineEvent[] {
  const main = !state.escortId
  switch (note.method) {
    case 'item/started':
      return itemStarted(state, escorts, note.params.item, now)
    case 'item/completed':
      return itemCompleted(state, escorts, note.params.item, now)
    case 'item/agentMessage/delta':
      return textDelta(state, note.params.itemId, 'assistant', note.params.delta, now)
    case 'item/plan/delta':
      return textDelta(state, note.params.itemId, 'plan', note.params.delta, now)
    case 'item/reasoning/summaryTextDelta':
      return reasoningDelta(state, note.params.itemId, 'summary', note.params.delta, now)
    case 'item/reasoning/summaryPartAdded':
      return note.params.summaryIndex > 0 ? reasoningDelta(state, note.params.itemId, 'summary', '\n\n', now) : []
    case 'item/reasoning/textDelta':
      return reasoningDelta(state, note.params.itemId, 'content', note.params.delta, now)
    case 'item/commandExecution/outputDelta':
      return outputDelta(state, note.params.itemId, note.params.delta)
    case 'item/fileChange/patchUpdated': {
      const item = state.running.get(note.params.itemId)
      if (item?.type !== 'fileChange') return []
      const updated = { ...item, changes: note.params.changes }
      state.running.set(item.id, updated)
      return upsert(state, updated, now)
    }
    case 'item/mcpToolCall/progress':
      return main ? [{ type: 'activity', text: excerpt(note.params.message) }] : []
    case 'item/autoApprovalReview/completed': {
      const { reviewId, review, action } = note.params
      if (review.status === 'approved') return []
      const reason = review.rationale ? ` ${review.rationale}` : ''
      return [notice(state, `review-${reviewId}`, 'warning', `Auto-review ${review.status === 'denied' ? 'blocked' : 'could not decide on'} ${describeReviewed(action, state.cwd)}.${reason}`, now)]
    }
    case 'turn/plan/updated':
      if (!main) return []
      return [
        {
          type: 'todos',
          todos: note.params.plan.map(({ step, status }, index) => ({
            id: String(index),
            text: step,
            status: status === 'completed' ? 'done' : status === 'inProgress' ? 'active' : 'pending',
          })),
        },
      ]
    case 'thread/tokenUsage/updated':
      return tokenUsage(state, escorts, note.params.tokenUsage)
    case 'thread/goal/updated': {
      const { objective, status } = note.params.goal
      const goal = `${status} ${objective}`
      if (goal === state.goal) return []
      state.goal = goal
      const label = GOAL_LABELS[status] ?? `Goal (${status})`
      return [notice(state, `goal-${now}`, status === 'active' || status === 'complete' ? 'info' : 'warning', `${label}: ${objective}`, now), { type: 'features-changed' }]
    }
    case 'thread/goal/cleared': {
      const had = state.goal !== undefined
      state.goal = undefined
      return had ? [notice(state, `goal-${now}`, 'info', 'Goal cleared.', now), { type: 'features-changed' }] : []
    }
    case 'model/rerouted':
      return [notice(state, `reroute-${now}`, 'warning', `Codex used ${note.params.toModel} instead of ${note.params.fromModel}.`, now)]
    case 'hook/completed': {
      const { run } = note.params
      if (run.status !== 'failed' && run.status !== 'blocked') return []
      const detail = [run.statusMessage, ...(run.entries ?? []).map((entry) => entry.text)].filter(Boolean).join('\n')
      return [notice(state, `hook-${now}`, 'warning', `A ${run.eventName ?? ''} hook ${run.status === 'blocked' ? 'blocked this' : 'failed'}.${detail ? `\n${detail}` : ''}`, now)]
    }
    case 'mcpServer/startupStatus/updated':
      if (!main || note.params.status !== 'failed') return []
      return [notice(state, `mcp-${note.params.name}`, 'warning', `MCP server ${note.params.name} is not available: ${excerpt(note.params.error ?? 'unknown reason', 300)}`, now)]
    case 'error':
      // The final error comes again with the end of the turn.
      return main && note.params.willRetry ? [{ type: 'activity', text: excerpt(`Retrying: ${note.params.error.message ?? 'connection lost'}`) }] : []
    case 'warning':
      // Subagents repeat the warnings their parent had at the start.
      return main ? [notice(state, `warning-${note.params.message}`, 'warning', note.params.message, now)] : []
    case 'guardianWarning':
      // The outcome of each auto-review is announced here too, approvals included.
      return /^Automatic approval review/i.test(note.params.message) ? [] : [notice(state, `warning-${note.params.message}`, 'warning', note.params.message, now)]
    default:
      return []
  }
}

const GOAL_LABELS: Record<string, string | undefined> = {
  active: 'Working towards',
  paused: 'Goal paused',
  blocked: 'Goal blocked',
  usageLimited: 'Goal stopped at the usage limit',
  budgetLimited: 'Goal stopped at its token budget',
  complete: 'Goal reached',
}

/**
 * Closes what a turn left open, because an interrupted turn does not complete its items. Commands stay open
 * after a turn: they really do go on in the background. `all` closes those too, for when the process is gone.
 */
export function settle(state: ThreadState, now: number, all: boolean): EngineEvent[] {
  const events: EngineEvent[] = []
  for (const [id, { type, text, at }] of state.streamed) {
    events.push({ type: 'transcript', op: { op: 'upsert', item: { type, id, at, text, ...owner(state), ...(type === 'plan' ? {} : { streaming: false }) } as TranscriptItem } })
  }
  state.streamed.clear()
  for (const [id, item] of state.running) {
    if (item.type === 'commandExecution' && !all) continue
    state.running.delete(id)
    const shown = toTranscriptItem(item, state, now)
    if (shown?.type !== 'tool') continue
    // An edit that never completed was never applied.
    events.push({ type: 'transcript', op: { op: 'upsert', item: { ...shown, status: item.type === 'fileChange' ? 'denied' : 'failed' } } })
  }
  return events
}

/* ---------------------------------------------------------------- items */

/** A finished turn sequence, oldest first, as the transcript the same work would have produced live. */
export function historyToTranscript(turns: Turn[], cwd: string): TranscriptItem[] {
  const state = createThreadState(cwd)
  const out: TranscriptItem[] = []
  for (const turn of turns) {
    const startedAt = (turn.startedAt ?? 0) * 1000
    let reviewing = false
    for (const item of turn.items ?? []) {
      if (item.type === 'enteredReviewMode') reviewing = true
      if (item.type === 'userMessage') {
        // The prompt of a review is Codex's own, not something the user wrote.
        const user = reviewing || isReviewTurn(turn) ? undefined : toUserItem(item, item.startedAtMs ?? startedAt)
        if (user) out.push(user)
        continue
      }
      const shown = toTranscriptItem(item, state, item.startedAtMs ?? startedAt)
      if (shown) out.push(shown.type === 'tool' && shown.status === 'running' ? { ...shown, status: 'failed' } : shown)
    }
    if (turn.status && turn.status !== 'inProgress') {
      out.push({
        type: 'turn-end',
        id: `end-${turn.id}`,
        at: turn.completedAt ? turn.completedAt * 1000 : startedAt,
        outcome: turn.status === 'failed' ? 'error' : turn.status === 'interrupted' ? 'interrupted' : 'completed',
        ...(turn.durationMs == null ? {} : { durationMs: turn.durationMs }),
      })
    }
  }
  return out
}

const isReviewTurn = (turn: Turn) => (turn.items ?? []).some((item) => item.type === 'enteredReviewMode' || item.type === 'exitedReviewMode')

/** The id a user message has in the realm: the one it was sent with, if a client gave it one. */
export const userItemId = (item: Extract<ItemPayload, { type: 'userMessage' }>) => item.clientId || item.id

function toUserItem(item: Extract<ThreadItem, { type: 'userMessage' }>, at: number): TranscriptItem | undefined {
  const text = (item.content ?? []).map((part) => (part.type === 'text' ? part.text : '')).filter(Boolean).join('\n')
  const images = (item.content ?? []).map(toImage).filter((image) => image !== undefined)
  if (!text && !images.length) return undefined
  return { type: 'user', id: userItemId(item), at, text, via: 'history', ...(images.length ? { images } : {}) }
}

function toImage(part: UserInput): ImageInput | undefined {
  const match = part.type === 'image' ? /^data:(image\/(?:png|jpeg|gif|webp));base64,(.+)$/s.exec(part.url ?? '') : null
  return match ? { mediaType: match[1] as ImageInput['mediaType'], data: match[2] as string } : undefined
}

const owner = (state: ThreadState) => (state.escortId ? { escortId: state.escortId } : {})

function notice(state: ThreadState, id: string, level: 'info' | 'warning' | 'error', text: string, now: number): EngineEvent {
  return { type: 'transcript', op: { op: 'upsert', item: { type: 'notice', id, at: now, level, text, ...owner(state) } } }
}

function upsert(state: ThreadState, item: ThreadItem, now: number): EngineEvent[] {
  const shown = toTranscriptItem(item, state, now)
  return shown ? [{ type: 'transcript', op: { op: 'upsert', item: shown } }] : []
}

function itemStarted(state: ThreadState, escorts: Escorts, item: ThreadItem, now: number): EngineEvent[] {
  if (item.type === 'agentMessage' || item.type === 'reasoning' || item.type === 'plan') {
    // Shown from the first text on; an item may also end without ever having any.
    return state.escortId ? [] : [{ type: 'activity', text: item.type === 'reasoning' ? 'Thinking' : item.type === 'plan' ? 'Writing a plan' : 'Writing' }]
  }
  state.running.set(item.id, item)
  const activity = describeActivity(item, state.cwd)
  const events: EngineEvent[] = [...upsert(state, item, now), ...escortEvents(escorts, item, now)]
  if (!activity) return events
  if (!state.escortId) return [...events, { type: 'activity', text: activity }]
  const escort = escorts.get(state.escortId)
  if (escort) events.push(update(escorts, { ...escort, activity }))
  return events
}

function itemCompleted(state: ThreadState, escorts: Escorts, item: ThreadItem, now: number): EngineEvent[] {
  const at = state.streamed.get(item.id)?.at ?? now
  state.running.delete(item.id)
  state.streamed.delete(item.id)
  state.outputSize.delete(item.id)
  return [...upsert(state, item, at), ...escortEvents(escorts, item, now)]
}

function textDelta(state: ThreadState, itemId: string, type: 'assistant' | 'thinking' | 'plan', delta: string, now: number, source?: 'summary' | 'content'): EngineEvent[] {
  if (!delta) return []
  const known = state.streamed.get(itemId)
  if (known) {
    known.text += delta
    return [{ type: 'transcript', op: { op: 'append', itemId, field: 'text', text: delta } }]
  }
  state.streamed.set(itemId, { type, text: delta, at: now, source })
  const item = { type, id: itemId, at: now, text: delta, ...owner(state), ...(type === 'plan' ? {} : { streaming: true }) } as TranscriptItem
  return [{ type: 'transcript', op: { op: 'upsert', item } }]
}

/** Models stream a summary, the raw reasoning, or both; the first kind to arrive is the one shown. */
function reasoningDelta(state: ThreadState, itemId: string, source: 'summary' | 'content', delta: string, now: number): EngineEvent[] {
  const known = state.streamed.get(itemId)
  if (known && known.source !== source) return []
  return textDelta(state, itemId, 'thinking', delta, now, source)
}

function outputDelta(state: ThreadState, itemId: string, delta: string): EngineEvent[] {
  if (!delta || !state.running.has(itemId)) return []
  const size = (state.outputSize.get(itemId) ?? 0) + delta.length
  state.outputSize.set(itemId, size)
  // The completed item brings a clipped version of the whole output.
  if (size > MAX_STREAMED_OUTPUT) return []
  return [{ type: 'transcript', op: { op: 'append', itemId, field: 'output', text: delta } }]
}

const MAX_STREAMED_OUTPUT = 200_000

/** Undefined for items that have no place in a transcript, including types this version does not know. */
export function toTranscriptItem(item: ThreadItem, state: Pick<ThreadState, 'cwd' | 'escortId'>, now: number): TranscriptItem | undefined {
  const base = { id: item.id, at: item.startedAtMs ?? now, ...(state.escortId ? { escortId: state.escortId } : {}) }
  const tool = (name: string, kind: ToolKind, title: string, status: string | undefined, rest: Partial<Extract<TranscriptItem, { type: 'tool' }>> = {}) =>
    ({ ...base, type: 'tool', name, kind, title, status: toolStatus(status), ...defined(rest) }) as TranscriptItem

  switch (item.type) {
    case 'agentMessage':
      return item.text ? { ...base, type: 'assistant', text: item.text } : undefined
    case 'reasoning': {
      const text = (item.summary?.length ? item.summary : (item.content ?? [])).join('\n\n')
      return text ? { ...base, type: 'thinking', text } : undefined
    }
    case 'plan':
      return item.text ? { ...base, type: 'plan', text: item.text.trimEnd() } : undefined
    case 'commandExecution':
      return tool('Shell', commandKind(item), unwrapShell(item.command), item.status, {
        output: item.aggregatedOutput ? clip(item.aggregatedOutput) : undefined,
        exitCode: item.exitCode ?? undefined,
        durationMs: item.durationMs ?? undefined,
      })
    case 'fileChange': {
      const diffs = (item.changes ?? []).map((change) => toFileDiff(change, state.cwd))
      return tool('Edit', 'edit', summarizePaths(diffs.map((diff) => diff.path)), item.status, { diffs })
    }
    case 'mcpToolCall':
      return tool(`${item.server}.${item.tool}`, 'mcp', excerpt(`${item.tool} ${inline(item.arguments)}`, 120), item.status, {
        input: item.arguments,
        output: item.error?.message ?? (item.result ? clip(contentText(item.result)) : undefined),
        durationMs: item.durationMs ?? undefined,
      })
    case 'dynamicToolCall':
      return tool(item.tool, 'other', excerpt(`${item.tool} ${inline(item.arguments)}`, 120), item.status, {
        input: item.arguments,
        output: item.contentItems ? clip(contentText({ content: item.contentItems })) : undefined,
        durationMs: item.durationMs ?? undefined,
      })
    case 'collabAgentToolCall':
      return tool('Agent', 'agent', describeCollab(item), item.status, { input: item.prompt ? { prompt: item.prompt } : undefined, output: agentMessages(item) })
    case 'subAgentActivity':
      return item.kind === 'started' ? tool('Agent', 'agent', `Start ${agentName(item.agentPath)}`, 'completed') : undefined
    case 'webSearch':
      return tool('Web search', 'web', describeSearch(item), item.query || item.action?.type !== 'other' ? 'completed' : 'inProgress')
    case 'imageView':
      return tool('View image', 'read', displayPath(item.path, state.cwd), 'completed')
    case 'imageGeneration':
      return tool('Generate image', 'other', item.revisedPrompt ? excerpt(item.revisedPrompt, 120) : 'Generate an image', item.status, { output: item.savedPath })
    case 'sleep':
      return tool('Wait', 'other', `Wait ${Math.round((item.durationMs ?? 0) / 1000)} s`, 'completed')
    case 'hookPrompt':
      return { ...base, type: 'notice', level: 'info', text: `Hook: ${(item.fragments ?? []).map((fragment) => fragment.text).join('\n')}` }
    case 'enteredReviewMode':
      return { ...base, type: 'notice', level: 'info', text: `Reviewing ${item.review ?? 'the changes'}` }
    case 'contextCompaction':
      return { ...base, type: 'compaction' }
    default:
      // userMessage: the realm records orders itself. exitedReviewMode: its text follows as a message.
      return undefined
  }
}

function toolStatus(status: string | undefined): Extract<TranscriptItem, { type: 'tool' }>['status'] {
  switch (status) {
    case 'inProgress':
    case 'in_progress':
    case 'generating':
      return 'running'
    case 'failed':
    case 'interrupted':
      return 'failed'
    case 'declined':
      return 'denied'
    default:
      return 'done'
  }
}

type Command = Extract<ItemPayload, { type: 'commandExecution' }>

function commandKind(item: Command): ToolKind {
  const types = new Set((item.commandActions ?? []).map((action) => action.type))
  if (!types.size || types.has('unknown')) return 'command'
  return types.size === 1 && types.has('read') ? 'read' : 'search'
}

function describeActivity(item: ThreadItem, cwd: string): string | undefined {
  switch (item.type) {
    case 'commandExecution':
      return excerpt(`Running ${unwrapShell(item.command)}`)
    case 'fileChange':
      return `Editing ${summarizePaths((item.changes ?? []).map((change) => displayPath(change.path, cwd)))}`
    case 'mcpToolCall':
      return `Using ${item.server}: ${item.tool}`
    case 'webSearch':
      return 'Searching the web'
    case 'collabAgentToolCall':
      return describeCollab(item)
    case 'imageGeneration':
      return 'Generating an image'
    case 'sleep':
      return 'Waiting'
    case 'enteredReviewMode':
      return 'Reviewing'
    case 'contextCompaction':
      return 'Compacting the conversation'
    default:
      return undefined
  }
}

function summarizePaths(paths: string[]): string {
  if (paths.length <= 1) return paths[0] ?? 'files'
  return `${paths[0]} and ${paths.length - 1} more`
}

function describeSearch({ query, action }: Extract<ItemPayload, { type: 'webSearch' }>): string {
  if (action?.pattern) return `Find "${action.pattern}" in ${action.url ?? 'a page'}`
  return action?.query || action?.queries?.join(', ') || action?.url || query || 'Search the web'
}

/** In full, because the user may go on to allow it. */
export function describeReviewed(action: AutoReview['action'], cwd: string): string {
  const where = action.cwd && action.cwd !== cwd ? ` in ${action.cwd}` : ''
  const describe = (): string => {
    if (action.command) return `\`${unwrapShell(action.command)}\`${where}`
    if (action.program) return `\`${quoteWords([action.program, ...(action.argv ?? []).slice(1)])}\`${where}`
    if (action.stdin) return `typing \`${action.stdin}\` into a running command`
    if (action.type === 'applyPatch') return `an edit to ${(action.files ?? []).map((file) => displayPath(file, cwd)).join(', ') || 'files'}`
    if (action.type === 'networkAccess') return `a connection to ${action.target ?? action.host}`
    if (action.type === 'mcpToolCall') return `${action.server}.${action.toolName}`
    if (action.permissions) return `a request to ${describePermissions(action.permissions) || 'have more access'}`
    return 'an action'
  }
  return reveal(describe())
}

function contentText({ content, structuredContent }: { content?: unknown[]; structuredContent?: unknown }): string {
  const parts = (content ?? []).map((part) => {
    const { type, text } = part as { type?: string; text?: string }
    return text ?? `[${(type ?? 'content').replace(/^input/, '').toLowerCase()}]`
  })
  return parts.join('\n') || (structuredContent ? JSON.stringify(structuredContent, null, 2) : '')
}

function inline(value: unknown): string {
  const text = value === undefined || value === null ? '' : JSON.stringify(value)
  return text === '{}' ? '' : text
}

const defined = <T extends object>(value: T): T => Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as T

/* ---------------------------------------------------------------- usage */

function tokenUsage(state: ThreadState, escorts: Escorts, usage: { total: TokenBreakdown; last: TokenBreakdown; modelContextWindow?: number | null }): EngineEvent[] {
  const { total, last, modelContextWindow: window } = usage
  const before = state.total
  state.total = total
  const events: EngineEvent[] = []

  // Without an earlier total, or when a rewind made it smaller, only the latest response is known to be new.
  const shrunk = before && (total.inputTokens < before.inputTokens || total.outputTokens < before.outputTokens)
  const delta = before && !shrunk ? difference(total, before) : last
  // Resuming a thread repeats its last figures before any turn has run.
  if (state.turnActive && (delta.inputTokens > 0 || delta.outputTokens > 0)) {
    events.push({ type: 'usage', delta: { inputTokens: delta.inputTokens, outputTokens: delta.outputTokens, cachedTokens: delta.cachedInputTokens } })
  }
  if (!state.escortId) {
    if (window) events.push({ type: 'context', context: { used: Math.min(last.totalTokens, window), window } })
    return events
  }
  const escort = escorts.get(state.escortId)
  if (escort) events.push(update(escorts, { ...escort, tokens: total.totalTokens }))
  return events
}

const difference = (a: TokenBreakdown, b: TokenBreakdown): TokenBreakdown => ({
  totalTokens: a.totalTokens - b.totalTokens,
  inputTokens: a.inputTokens - b.inputTokens,
  cachedInputTokens: Math.max(0, a.cachedInputTokens - b.cachedInputTokens),
  outputTokens: a.outputTokens - b.outputTokens,
})

/* -------------------------------------------------------------- escorts */

/** Threads an item shows to belong to subagents. */
export function agentThreads(item: ThreadItem): string[] {
  if (item.type === 'subAgentActivity') return [item.agentThreadId]
  if (item.type === 'collabAgentToolCall') return item.receiverThreadIds ?? []
  return []
}

export function describeAgent(escorts: Escorts, thread: Thread, now: number): EngineEvent {
  const known = escorts.get(thread.id)
  const name = (known?.name !== 'Agent' && known?.name) || thread.agentNickname || 'Agent'
  return update(escorts, {
    ...(known ?? { id: thread.id, status: 'working', startedAt: now }),
    name,
    task: known?.task || excerpt(thread.preview ?? '', 120) || thread.agentRole || name,
  })
}

export function agentTurn(escorts: Escorts, threadId: string, status: Turn['status'], now: number): EngineEvent[] {
  const escort = escorts.get(threadId)
  if (!escort) return []
  if (status === 'inProgress') return [update(escorts, { ...escort, status: 'working', endedAt: undefined })]
  return [update(escorts, { ...escort, status: status === 'failed' ? 'failed' : status === 'interrupted' ? 'stopped' : 'done', activity: undefined, endedAt: now })]
}

function escortEvents(escorts: Escorts, item: ThreadItem, now: number): EngineEvent[] {
  if (item.type === 'subAgentActivity') {
    const known = escorts.get(item.agentThreadId)
    const name = agentName(item.agentPath)
    if (!known) return item.kind === 'started' ? [update(escorts, { id: item.agentThreadId, name, task: name, status: 'working', startedAt: now })] : []
    // Its own thread reports when it stops; this only repeats that.
    return known.name === 'Agent' ? [update(escorts, { ...known, name, task: known.task === 'Agent' ? name : known.task })] : []
  }
  if (item.type !== 'collabAgentToolCall') return []
  const events: EngineEvent[] = []
  for (const id of item.receiverThreadIds ?? []) {
    const known = escorts.get(id)
    if (!known) {
      events.push(update(escorts, { id, name: 'Agent', task: excerpt(item.prompt ?? '', 120) || 'Agent', status: 'working', startedAt: now }))
      continue
    }
    const status = escortStatus(item.agentsStates?.[id]?.status)
    if (status && status !== known.status) events.push(update(escorts, { ...known, status, endedAt: status === 'working' ? undefined : now }))
  }
  return events
}

function escortStatus(status: AgentStatus | undefined): Escort['status'] | undefined {
  switch (status) {
    case 'completed':
      return 'done'
    case 'errored':
    case 'notFound':
      return 'failed'
    case 'interrupted':
      return 'stopped'
    default:
      // Before it runs and after it was closed, what its own turns said still stands.
      return undefined
  }
}

function update(escorts: Escorts, escort: Escort): EngineEvent {
  escorts.set(escort.id, escort)
  return { type: 'escort', escort }
}

const agentName = (path: string | undefined) => path?.split('/').filter(Boolean).at(-1)?.replaceAll('_', ' ') ?? 'agent'

function describeCollab(item: Extract<ItemPayload, { type: 'collabAgentToolCall' }>): string {
  const count = item.receiverThreadIds?.length ?? 0
  const agents = count > 1 ? `${count} agents` : 'an agent'
  switch (item.tool) {
    case 'spawnAgent':
      return excerpt(`Start an agent${item.prompt ? `: ${item.prompt}` : ''}`, 120)
    case 'wait':
      return `Wait for ${agents}`
    case 'closeAgent':
      return `Close ${agents}`
    case 'resumeAgent':
      return `Resume ${agents}`
    case 'interruptAgent':
      return `Interrupt ${agents}`
    case 'listAgents':
      return 'List agents'
    default:
      return excerpt(`Message ${agents}${item.prompt ? `: ${item.prompt}` : ''}`, 120)
  }
}

function agentMessages(item: Extract<ItemPayload, { type: 'collabAgentToolCall' }>): string | undefined {
  const messages = Object.values(item.agentsStates ?? {}).map((state) => state?.message).filter(Boolean)
  return messages.length ? clip(messages.join('\n\n')) : undefined
}
