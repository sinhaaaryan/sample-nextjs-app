import type { CanUseTool, ElicitationRequest, ElicitationResult, PermissionResult, PermissionRuleValue, PermissionUpdate } from '@anthropic-ai/claude-agent-sdk'
import type { PendingRequest, Question, RequestOption, RequestResponse } from '@shared/types'
import { excerpt, reveal } from '@shared/util'
import { clipInput, displayPath, isRecord, mcpToolName, proposedDiffs, str, toolKind, toolTitle, toolWarnings, type ToolInput } from './tools'

export type AskOptions = Omit<Parameters<CanUseTool>[2], 'signal'>
type PermissionRequest = Extract<PendingRequest, { kind: 'permission' }>
type Suggestions = PermissionUpdate[] | undefined

/* ------------------------------------------------------- "always allow" */

const MODE_GRANTS: Record<string, string> = {
  acceptEdits: 'all file edits in the project',
  auto: 'whatever auto mode judges safe',
  bypassPermissions: 'everything, without asking',
  default: 'nothing further without asking',
  dontAsk: 'only what is already allowed',
  plan: 'planning only',
}

function scope(destination: PermissionUpdate['destination']): string {
  switch (destination) {
    case 'userSettings': return 'in every project'
    case 'projectSettings': return 'in this project, for everyone who uses it'
    case 'localSettings': return 'in this project'
    case 'session':
    case 'cliArg': return 'for this session'
  }
}

const quote = (command: string): string => `\`${excerpt(reveal(command), 80)}\``

function describeRule({ toolName, ruleContent }: PermissionRuleValue): string {
  const mcp = mcpToolName(toolName)
  if (mcp) return `${mcp.tool} from ${mcp.server}`
  if (!ruleContent) return toolName.startsWith('mcp__') ? `every tool from ${toolName.slice(5)}` : `every use of ${toolName}`
  if (toolKind(toolName) === 'command') {
    const prefix = /^(.*?)(?::\*| \*)$/s.exec(ruleContent)
    return prefix ? `commands starting with ${quote(prefix[1]!)}` : quote(ruleContent)
  }
  if (toolName === 'WebFetch') return `fetching from ${ruleContent.replace(/^domain:/, '')}`
  if (toolName === 'Read') return `reading ${ruleContent}`
  if (toolName === 'Edit' || toolName === 'Write') return `editing ${ruleContent}`
  return `${toolName} ${ruleContent}`
}

function describeUpdate(update: PermissionUpdate, cwd: string): string | undefined {
  const where = scope(update.destination)
  switch (update.type) {
    case 'addRules':
    case 'replaceRules': {
      const rules = update.rules.map(describeRule).join(' and ')
      const verb = update.behavior === 'allow' ? '' : update.behavior === 'deny' ? 'never ' : 'ask about '
      return `${verb}${rules} ${where}`
    }
    case 'removeRules':
      return `drop the ${update.behavior} rule for ${update.rules.map(describeRule).join(' and ')} ${where}`
    case 'setMode':
      return `${MODE_GRANTS[update.mode] ?? update.mode} ${where}`
    case 'addDirectories': {
      const added = update.directories.filter((directory) => displayPath(directory, cwd) !== '.')
      return added.length > 0 ? `access to ${added.join(' and ')} ${where}` : undefined
    }
    case 'removeDirectories':
      return `no more access to ${update.directories.join(' and ')} ${where}`
  }
}

/**
 * What "always allow" applies. For a command, Claude Code suggests a rule for it and, as an alternative, a switch
 * to accepting all edits. The rule is enough, and approving one command should not change the stance.
 */
export function lastingGrant(suggestions: Suggestions): PermissionUpdate[] {
  const updates = suggestions ?? []
  return updates.some((update) => update.type === 'addRules') ? updates.filter((update) => update.type !== 'setMode') : updates
}

/** Says what accepting the updates would allow, all of it. */
export function describeSuggestions(updates: PermissionUpdate[], cwd: string): string | undefined {
  const parts = updates.map((update) => describeUpdate(update, cwd)).filter((part) => part !== undefined)
  return parts.length > 0 ? parts.join(', and ') : undefined
}

/* ---------------------------------------------------- permission requests */

function permissionTitle(name: string, input: ToolInput, cwd: string): string {
  const title = toolTitle(name, input, cwd)
  switch (toolKind(name)) {
    case 'command': return excerpt(`Run ${title}`, 84)
    case 'edit': return `${name === 'Write' ? 'Write' : 'Edit'} ${title}`
    case 'read': return `Read ${title}`
    case 'search': return `Search for ${title}`
    case 'web': return name === 'WebSearch' ? `Search the web for ${title}` : `Fetch ${title}`
    case 'mcp': return `Use ${title}`
    default: return title === name ? `Use ${name}` : `${name}: ${title}`
  }
}

function permissionReason(ask: AskOptions, cwd: string): string | undefined {
  const outside = ask.blockedPath && displayPath(ask.blockedPath, cwd) === ask.blockedPath ? `Reaches outside the project: ${ask.blockedPath}` : undefined
  const parts = [
    ask.autoModeUnchecked ? 'Auto mode could not run its safety check on this one.' : undefined,
    ask.matchedAskRule ? 'One of your rules asks for approval here.' : undefined,
    ask.decisionReason,
    outside,
    ask.description,
  ]
  return reveal(parts.filter(Boolean).join('\n')) || undefined
}

export interface AskContext {
  cwd: string
  now: number
  escortId?: string
  /** For edits, what the file holds now (null: no such file), or why that is not known. */
  current?: string | null
  hidden?: string
  /** Where the path really leads, if not where it says. */
  target?: string
}

export function permissionRequest(name: string, input: ToolInput, ask: AskOptions, context: AskContext): PermissionRequest {
  const { cwd, current, hidden, target } = context
  const kind = toolKind(name)
  const allow: RequestOption = { id: 'allow', label: 'Allow once', role: 'allow' }
  const deny: RequestOption = { id: 'deny', label: 'Deny', role: 'deny' }
  const grant = ask.suppressAlwaysAllowRule ? undefined : describeSuggestions(lastingGrant(ask.suggestions), cwd)
  const always: RequestOption[] = grant ? [{ id: 'allow-always', label: reveal(`Always allow ${grant}`), role: 'allow-always' }] : []
  const warnings = toolWarnings(name, input, cwd, { text: current, hidden, target }).map(reveal)
  return {
    id: ask.requestId,
    kind: 'permission',
    createdAt: context.now,
    escortId: context.escortId,
    title: excerpt(reveal(ask.title ?? permissionTitle(name, input, cwd)), 200),
    reason: permissionReason(ask, cwd),
    tool: {
      name,
      kind,
      command: kind === 'command' ? str(input.command) : undefined,
      cwd,
      diffs: kind === 'edit' ? proposedDiffs(name, input, cwd, current) : undefined,
      warnings: warnings.length > 0 ? warnings : undefined,
      input: clipInput(input),
    },
    // Claude Code marks some requests as too easy to approve by accident; those start on Deny.
    options: ask.defaultToNo ? [deny, allow, ...always] : [allow, ...always, deny],
  }
}

const DENIED = 'The user denied this action. Do not try to do the same thing another way; carry on without it, or ask.'

export function denial(message?: string): PermissionResult {
  const reason = message?.trim()
  return { behavior: 'deny', message: reason ? `The user denied this action and said: ${reason}` : DENIED, decisionClassification: 'user_reject' }
}

export function permissionResult(request: PermissionRequest, response: RequestResponse, suggestions: Suggestions): PermissionResult {
  const option = request.options.find((candidate) => candidate.id === response.optionId)
  if (!option) throw new Error('Choose whether to allow or deny this.')
  switch (option.id) {
    case 'allow': return { behavior: 'allow', decisionClassification: 'user_temporary' }
    case 'allow-always': return { behavior: 'allow', updatedPermissions: lastingGrant(suggestions), decisionClassification: 'user_permanent' }
    default: return denial(response.message)
  }
}

/* ------------------------------------------------------------- questions */

export function questionRequest(input: ToolInput, id: string, now: number, escortId?: string): Extract<PendingRequest, { kind: 'question' }> | undefined {
  if (!Array.isArray(input.questions)) return undefined
  const questions = input.questions.filter(isRecord).flatMap((question, index): Question[] => {
    const text = str(question.question)
    if (!text) return []
    const options = Array.isArray(question.options) ? question.options.filter(isRecord) : []
    return [{
      id: `q${index + 1}`,
      header: str(question.header),
      text,
      multiSelect: question.multiSelect === true,
      options: options.map((option) => ({ label: str(option.label) ?? '', description: str(option.description), preview: str(option.preview) })),
      allowText: true,
    }]
  })
  if (questions.length === 0) return undefined
  return { id, kind: 'question', createdAt: now, escortId, title: questions.length === 1 ? questions[0]!.text : `${questions.length} questions`, questions }
}

export function questionResult(questions: Question[], input: ToolInput, response: RequestResponse): PermissionResult {
  const answers: Record<string, string> = {}
  for (const question of questions) {
    const given = response.answers?.[question.id]
    const text = (Array.isArray(given) ? given.join(', ') : given === undefined ? '' : String(given)).trim()
    if (text) answers[question.text] = text
  }
  const note = response.message?.trim()
  if (Object.keys(answers).length === 0) {
    return {
      behavior: 'deny',
      message: note ? `The user did not pick an answer but said: ${note}` : 'The user chose not to answer. Use your best judgement, and say what you assumed.',
      decisionClassification: 'user_reject',
    }
  }
  const [first] = questions
  for (const question of questions) answers[question.text] ??= '[No preference]'
  return {
    behavior: 'allow',
    updatedInput: { ...input, answers, ...(note && first ? { annotations: { [first.text]: { notes: note } } } : {}) },
    decisionClassification: 'user_temporary',
  }
}

/* ------------------------------------------------------------------ plan */

export function planRequest(input: ToolInput, id: string, now: number, escortId?: string): Extract<PendingRequest, { kind: 'plan' }> {
  return {
    id,
    kind: 'plan',
    createdAt: now,
    escortId,
    title: 'Approve the plan',
    plan: str(input.plan) ?? 'The plan is in the messages above.',
    options: [
      { id: 'approve-edits', label: 'Approve, edit freely', description: 'Edits files in the project without asking, asks before other commands', role: 'allow' },
      { id: 'approve-ask', label: 'Approve, ask first', description: 'Asks before each edit and command', role: 'allow' },
      { id: 'keep-planning', label: 'Keep planning', description: 'Say what should change', role: 'deny' },
    ],
  }
}

export function planResult(response: RequestResponse): PermissionResult {
  switch (response.optionId) {
    case 'approve-edits':
    case 'approve-ask':
      return {
        behavior: 'allow',
        updatedPermissions: [{ type: 'setMode', mode: response.optionId === 'approve-edits' ? 'acceptEdits' : 'default', destination: 'session' }],
        decisionClassification: 'user_temporary',
      }
    case 'keep-planning': {
      const feedback = response.message?.trim()
      return {
        behavior: 'deny',
        message: feedback
          ? `The user wants to keep planning. Change the plan accordingly, then present it again: ${feedback}`
          : 'The user wants to keep planning. Ask what should change, or improve the plan and present it again.',
        decisionClassification: 'user_reject',
      }
    }
    default:
      throw new Error('Choose whether to approve the plan or keep planning.')
  }
}

/* ----------------------------------------------------------------- forms */

export function formRequest(request: ElicitationRequest, id: string, now: number): Extract<PendingRequest, { kind: 'form' }> {
  return {
    id,
    kind: 'form',
    createdAt: now,
    title: request.title ?? `${request.displayName ?? request.serverName} needs your input`,
    message: [request.message, request.description].filter(Boolean).join('\n\n'),
    schema: request.mode === 'url' ? undefined : request.requestedSchema,
    url: request.url,
  }
}

export function formResult(response: RequestResponse): ElicitationResult {
  if (response.optionId === 'decline') return { action: 'decline' }
  return { action: 'accept', content: response.answers ?? {} }
}
