import { resolve } from 'node:path'
import type { FileDiff, PendingRequest, Question, RequestOption, RequestResponse } from '@shared/types'
import { excerpt, reveal } from '@shared/util'
import { diffTexts, linkTarget, onDisk } from '../files'
import { describePermissions, displayPath, quoteWords, toFileDiff, unwrapShell } from './format'
import type { CommandDecision, FileUpdateChange, NetworkAmendment, RequestedPermissions, ServerRequest, ServerRequests, ThreadItem } from './protocol'

/** What to send back, and what else follows from the user's answer. */
export interface Answer {
  result: unknown
  /** The protocol has no field for the user's guidance, so it has to be sent as a message of its own. */
  guidance?: string
  /** Codex stops the turn on this answer, so guidance can only follow as a new turn. */
  endsTurn?: boolean
}

export interface OpenRequest {
  request: PendingRequest
  answer(response: RequestResponse): Answer
}

export interface RequestContext {
  id: string
  now: number
  cwd: string
  escortId?: string
  /** The item the request is about, as last seen. */
  item?: ThreadItem
}

/** Undefined for requests this adapter cannot present, which must then be refused. */
export function openRequest(asked: ServerRequest, context: RequestContext): OpenRequest | undefined {
  switch (asked.method) {
    case 'item/commandExecution/requestApproval':
      return commandApproval(asked.params, context)
    case 'item/fileChange/requestApproval':
      return fileApproval(asked.params, context)
    case 'item/permissions/requestApproval':
      return permissionGrant(asked.params, context)
    case 'item/tool/requestUserInput':
      return userInput(asked.params, context)
    case 'mcpServer/elicitation/request':
      return elicitation(asked.params, context)
    default:
      return undefined
  }
}

type Choice = RequestOption & { result: unknown; endsTurn?: boolean }
type Permission = Extract<PendingRequest, { kind: 'permission' }>

const base = ({ id, now, escortId }: RequestContext) => ({ id, createdAt: now, ...(escortId ? { escortId } : {}) })

/** Everything in words may quote the agent, and is made safe to read here. The command itself is passed on as it is. */
function permission(context: RequestContext, about: Pick<Permission, 'title' | 'tool'> & { reason?: string | null; warnings?: string[] }, choices: Choice[]): OpenRequest {
  const { title, reason, tool, warnings = [] } = about
  return {
    request: {
      ...base(context),
      kind: 'permission',
      title: excerpt(reveal(title), 200),
      ...(reason ? { reason: reveal(reason) } : {}),
      tool: { ...tool, ...(warnings.length ? { warnings: warnings.map(reveal) } : {}) },
      options: choices.map(({ id, label, description, role }) => ({ id, label: reveal(label), ...(description ? { description: reveal(description) } : {}), role })),
    },
    answer: ({ optionId, message }) => {
      const choice = choices.find((option) => option.id === optionId) ?? (optionId ? undefined : choices.find((option) => option.role === 'deny'))
      if (!choice) throw new Error('Codex does not offer this answer.')
      return { result: choice.result, ...(message?.trim() ? { guidance: message.trim() } : {}), ...(choice.endsTurn ? { endsTurn: true } : {}) }
    },
  }
}

const CANCEL = { id: 'cancel', label: 'Deny and stop', description: 'Ends the turn.', role: 'deny', endsTurn: true } as const

/* ------------------------------------------------------------- commands */

function commandApproval(params: ServerRequests['item/commandExecution/requestApproval'], context: RequestContext): OpenRequest {
  const command = params.command ? unwrapShell(params.command) : undefined
  const host = params.networkApprovalContext?.host
  const extra = params.additionalPermissions ? describePermissions(params.additionalPermissions) : ''
  const warnings = [...(leavesSandbox(params) ? ['Runs outside the sandbox.'] : []), ...(extra ? [`Also asks to ${extra}.`] : [])]
  const title = host ? `Connect to ${host}` : params.kind === 'writeStdin' ? 'Send input to a running command' : command ? `Run ${excerpt(reveal(command), 80)}` : 'Run a command'
  return permission(
    context,
    {
      title,
      reason: params.reason,
      warnings,
      tool: { name: host ? 'Network' : 'Shell', kind: host ? 'web' : 'command', ...(command ? { command } : {}), cwd: params.cwd ?? context.cwd },
    },
    commandDecisions(params).map((decision) => commandChoice(decision, host)).filter((choice) => choice !== undefined),
  )
}

/**
 * Codex has no field for this. But an agent can only give a reason when it asks to leave the sandbox, and the
 * other reasons are Codex's own: a rule that wants an approval, or permissions that are listed.
 */
function leavesSandbox(params: ServerRequests['item/commandExecution/requestApproval']): boolean {
  if (params.approvalId?.startsWith('sandbox-retry:')) return true
  if ((params.kind ?? 'command') !== 'command' || params.networkApprovalContext || params.additionalPermissions || !params.reason) return false
  return Boolean(params.proposedExecpolicyAmendment) || !params.reason.startsWith(`\`${params.command}\` requires approval`)
}

function commandDecisions(params: ServerRequests['item/commandExecution/requestApproval']): CommandDecision[] {
  const offered = params.availableDecisions
  const plainCommand = !params.networkApprovalContext && (params.kind ?? 'command') === 'command'
  // For plain commands the list only holds what Codex's own terminal UI shows; it accepts these as well.
  const always: CommandDecision[] = plainCommand || !offered ? ['accept', 'acceptForSession', 'decline'] : []
  const amendments: CommandDecision[] = offered
    ? []
    : [
        ...(params.proposedExecpolicyAmendment?.length ? [{ acceptWithExecpolicyAmendment: { execpolicy_amendment: params.proposedExecpolicyAmendment } }] : []),
        ...(params.proposedNetworkPolicyAmendments ?? []).map((amendment) => ({ applyNetworkPolicyAmendment: { network_policy_amendment: amendment } })),
      ]
  const all = [...always, ...(offered ?? ['cancel']).filter((decision) => typeof decision !== 'string' || !always.includes(decision)), ...amendments]
  const rank = (decision: CommandDecision) =>
    typeof decision !== 'string' ? 2 : (({ accept: 0, acceptForSession: 1, decline: 3, cancel: 4 }) as Record<string, number>)[decision] ?? 5
  return all.sort((a, b) => rank(a) - rank(b))
}

function commandChoice(decision: CommandDecision, host: string | undefined): Choice | undefined {
  const result = { decision }
  if (decision === 'accept') return { id: 'accept', label: 'Allow once', role: 'allow', result }
  if (decision === 'acceptForSession') {
    return host
      ? { id: 'session', label: 'Allow for this session', description: `Connections to ${host} are not asked about again in this session.`, role: 'allow-always', result }
      : { id: 'session', label: 'Allow for this session', description: 'Only this exact command.', role: 'allow-always', result }
  }
  if (decision === 'decline') return { id: 'decline', label: 'Deny', description: 'The agent carries on without it.', role: 'deny', result }
  if (decision === 'cancel') return { ...CANCEL, result }
  if (typeof decision === 'string') return undefined
  if ('acceptWithExecpolicyAmendment' in decision) {
    const prefix = quoteWords(decision.acceptWithExecpolicyAmendment.execpolicy_amendment)
    return {
      id: 'rule',
      label: `Always allow \`${excerpt(reveal(prefix), 80)}\``,
      description: `Every command starting with \`${prefix}\`, in all projects, without the sandbox. Saved in Codex's rules.`,
      role: 'allow-always',
      result,
    }
  }
  if ('applyNetworkPolicyAmendment' in decision) return hostRule(decision.applyNetworkPolicyAmendment.network_policy_amendment, result)
  return undefined
}

function hostRule({ host, action }: NetworkAmendment, result: unknown): Choice {
  const description = "In all projects. Saved in Codex's rules."
  return action === 'deny'
    ? { id: `deny-${host}`, label: `Always block ${host}`, description, role: 'deny', result }
    : { id: `allow-${host}`, label: `Always allow ${host}`, description, role: 'allow-always', result }
}

/* ------------------------------------------------------ files and access */

function fileApproval(params: ServerRequests['item/fileChange/requestApproval'], context: RequestContext): OpenRequest {
  const changes = context.item?.type === 'fileChange' ? (context.item.changes ?? []) : []
  const proposed = changes.map((change) => proposedChange(change, context.cwd))
  const diffs = proposed.map(({ diff }) => diff)
  const first = diffs[0]?.path
  const warnings = proposed.flatMap((change) => change.warnings)
  if (!first) warnings.push('Codex did not say which files, or what would change in them.')
  if (params.grantRoot) warnings.push(`Also asks to write anywhere in ${params.grantRoot} for the rest of the session.`)
  return permission(
    context,
    {
      title: !first ? 'Edit files' : diffs.length === 1 ? `Edit ${first}` : `Edit ${first} and ${diffs.length - 1} more`,
      reason: params.reason,
      warnings,
      tool: { name: 'Edit', kind: 'edit', cwd: context.cwd, diffs },
    },
    [
      { id: 'accept', label: 'Allow once', role: 'allow', result: { decision: 'accept' } },
      {
        id: 'session',
        label: 'Allow for this session',
        description: diffs.length === 1 ? `Later edits to ${first} are not asked about.` : 'Later edits to the same files are not asked about.',
        role: 'allow-always',
        result: { decision: 'acceptForSession' },
      },
      { id: 'decline', label: 'Deny', description: 'The agent carries on without it.', role: 'deny', result: { decision: 'decline' } },
      { ...CANCEL, result: { decision: 'cancel' } },
    ],
  )
}

/** Codex adds and moves files without a word about what is already there. */
function proposedChange(change: FileUpdateChange, cwd: string): { diff: FileDiff; warnings: string[] } {
  const { type, move_path: moved } = change.kind
  const target = resolve(cwd, moved || change.path)
  let diff = toFileDiff(change, cwd)
  const warnings: string[] = []
  const link = type === 'delete' ? undefined : linkTarget(target, cwd)
  if (link) warnings.push(`${diff.path} leads through a link to ${link}.`)
  if (moved) warnings.push(`Moves ${displayPath(change.path, cwd)} to ${diff.path}.`)
  const { text, hidden } = type === 'add' || (moved && target !== resolve(cwd, change.path)) ? onDisk(target) : { text: null }
  if (text !== null) {
    if (type === 'add') diff = text === undefined ? { ...diff, status: 'modified' } : diffTexts(diff.path, text, change.diff)
    if (moved || hidden) warnings.push(`Replaces ${diff.path}${hidden ? `; ${hidden}` : ', which already exists'}.`)
  }
  return { diff, warnings }
}

function permissionGrant(params: ServerRequests['item/permissions/requestApproval'], context: RequestContext): OpenRequest {
  const wanted = describePermissions(params.permissions) || 'have more access'
  const granted = grant(params.permissions)
  return permission(
    context,
    {
      title: `Asks to ${wanted}`,
      reason: params.reason,
      tool: { name: 'Permissions', kind: 'other', cwd: params.cwd ?? context.cwd, input: params.permissions },
    },
    [
      { id: 'turn', label: 'Allow for this turn', role: 'allow', result: { permissions: granted, scope: 'turn' } },
      { id: 'session', label: 'Allow for this session', role: 'allow-always', result: { permissions: granted, scope: 'session' } },
      { id: 'decline', label: 'Deny', role: 'deny', result: { permissions: {}, scope: 'turn' } },
    ],
  )
}

/** The answer has the shape of the request, minus what was not asked for. */
const grant = ({ network, fileSystem }: RequestedPermissions) => ({ ...(network ? { network } : {}), ...(fileSystem ? { fileSystem } : {}) })

/* ------------------------------------------------------------ questions */

function userInput(params: ServerRequests['item/tool/requestUserInput'], context: RequestContext): OpenRequest {
  const questions = params.questions.map((question): Question => ({
    id: question.id,
    ...(question.header ? { header: question.header } : {}),
    text: question.question,
    multiSelect: false,
    options: (question.options ?? []).map(({ label, description }) => ({ label, ...(description ? { description } : {}) })),
    allowText: Boolean(question.isOther) || !question.options?.length,
    ...(question.isSecret ? { secret: true } : {}),
  }))
  return {
    request: { ...base(context), kind: 'question', title: questionTitle(questions), questions },
    answer: ({ answers, message }) => {
      const out: Record<string, { answers: string[] }> = {}
      for (const { id, options } of questions) {
        const labels = new Set(options.map((option) => option.label))
        const given = toList(answers?.[id])
        // How Codex's own terminal UI marks what was typed rather than picked.
        if (given.length) out[id] = { answers: given.map((text) => (labels.has(text) ? text : `user_note: ${text}`)) }
      }
      return { result: { answers: out }, ...(message?.trim() ? { guidance: message.trim() } : {}) }
    },
  }
}

export const questionTitle = (questions: Question[]) => (questions.length === 1 ? (questions[0]?.text ?? 'Question') : `${questions.length} questions`)

export function toList(value: string[] | string | number | boolean | undefined): string[] {
  if (value === undefined) return []
  return (Array.isArray(value) ? value : [String(value)]).map((text) => text.trim()).filter(Boolean)
}

/* ------------------------------------------------------------------ mcp */

function elicitation(params: ServerRequests['mcpServer/elicitation/request'], context: RequestContext): OpenRequest | undefined {
  if (params._meta?.codex_approval_kind === 'mcp_tool_call') return mcpToolApproval(params, context)
  const message = params.message ?? ''
  const decided = (accepted: Record<string, unknown> | null) => (response: RequestResponse): Answer => ({
    result: response.optionId === 'accept' || (!response.optionId && response.answers) ? { action: 'accept', content: accepted && coerce(accepted, response.answers ?? {}), _meta: null } : { action: 'decline', content: null, _meta: null },
    ...(response.message?.trim() ? { guidance: response.message.trim() } : {}),
  })
  if (params.mode === 'form') {
    const schema = (params.requestedSchema ?? { type: 'object', properties: {} }) as Record<string, unknown>
    return { request: { ...base(context), kind: 'form', title: `${params.serverName} asks for input`, message, schema }, answer: decided(schema) }
  }
  if (params.mode === 'url' && params.url) {
    return { request: { ...base(context), kind: 'form', title: `${params.serverName} asks you to open a page`, message, url: params.url }, answer: decided(null) }
  }
  return undefined
}

/** Fields come back as text from some inputs; the server checks them against its schema. */
function coerce(schema: Record<string, unknown>, answers: NonNullable<RequestResponse['answers']>): Record<string, unknown> {
  const properties = (schema.properties ?? {}) as Record<string, { type?: string } | undefined>
  const out: Record<string, unknown> = {}
  for (const [field, value] of Object.entries(answers)) {
    const type = properties[field]?.type
    if (value === '' && type !== 'string') continue
    if (type === 'number' || type === 'integer') out[field] = Number(value)
    else if (type === 'boolean') out[field] = value === true || value === 'true'
    else if (type === 'array') out[field] = toList(value)
    else out[field] = Array.isArray(value) ? value.join(', ') : value
  }
  return out
}

/** Codex asks for approval of MCP tools through the same request it uses for forms. */
function mcpToolApproval(params: ServerRequests['mcpServer/elicitation/request'], context: RequestContext): OpenRequest {
  const meta = params._meta ?? {}
  const tool = meta.tool_name ?? 'a tool'
  const persist = [meta.persist ?? []].flat()
  const accept = (scope?: string) => ({ action: 'accept', content: {}, _meta: scope ? { persist: scope } : null })
  const choices: Choice[] = [{ id: 'accept', label: 'Allow once', role: 'allow', result: accept() }]
  if (persist.includes('session')) {
    choices.push({ id: 'session', label: 'Allow for this session', description: `Every use of ${tool}, with any input.`, role: 'allow-always', result: accept('session') })
  }
  if (persist.includes('always')) {
    choices.push({ id: 'always', label: `Always allow ${tool}`, description: "Every use of it, with any input. Saved in Codex's settings.", role: 'allow-always', result: accept('always') })
  }
  choices.push({ id: 'decline', label: 'Deny', description: 'The agent carries on without it.', role: 'deny', result: { action: 'decline', content: null, _meta: null } })
  const reason = meta.tool_description ?? params.message
  return permission(
    context,
    { title: `Use ${params.serverName}: ${tool}`, reason, tool: { name: `${params.serverName}.${tool}`, kind: 'mcp', input: meta.tool_params } },
    choices,
  )
}
