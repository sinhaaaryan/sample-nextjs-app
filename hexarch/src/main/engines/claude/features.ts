import type { AccountInfo, AgentInfo, McpServerStatus, ModelInfo, SDKControlGetUsageResponse, SlashCommand } from '@anthropic-ai/claude-agent-sdk'
import type { ActionDescriptor, CommandOption, EngineFeatures, Escort, McpServerInfo, ModelOption } from '@shared/types'
import { excerpt } from '@shared/util'
import { isRecord } from './tools'
import { stanceOptions } from './stance'

type RateLimits = SDKControlGetUsageResponse['rate_limits']
type Limit = NonNullable<EngineFeatures['limits']>[number]

export function modelOptions(models: ModelInfo[]): ModelOption[] {
  return models.map((model) => ({
    id: model.value,
    name: model.displayName,
    description: model.description,
    efforts: model.supportsEffort ? model.supportedEffortLevels : undefined,
    isDefault: model.value === 'default' || undefined,
  }))
}

/** The option a full model name belongs to. Several can match; the one the user picked wins. */
export function modelOptionFor(models: ModelInfo[], resolved: string, picked?: string): string {
  const matches = models.filter((model) => model.value === resolved || model.resolvedModel === resolved).map((model) => model.value)
  if (picked !== undefined && matches.includes(picked)) return picked
  return matches.find((value) => value !== 'default') ?? matches[0] ?? resolved
}

export function commandOptions(commands: SlashCommand[], terminalOnly: string[] = []): CommandOption[] {
  return commands
    .filter((command) => !command.name.startsWith('__') && !terminalOnly.includes(command.name))
    .map((command) => ({ name: `/${command.name}`, description: excerpt(command.description, 300), argumentHint: command.argumentHint || undefined }))
}

export function mcpServers(servers: McpServerStatus[]): McpServerInfo[] {
  return servers.map((server) => ({ name: server.name, status: server.status, tools: server.tools?.length, error: server.error }))
}

export function accountOf(account: AccountInfo): EngineFeatures['account'] {
  const provider = account.apiProvider && account.apiProvider !== 'firstParty' ? account.apiProvider : undefined
  const label = account.email ?? account.organization ?? provider ?? (account.apiKeySource && account.apiKeySource !== 'none' ? 'API key' : undefined)
  return label || account.subscriptionType ? { label: label ?? 'Claude account', plan: account.subscriptionType } : undefined
}

const WINDOWS = [['five_hour', '5-hour limit'], ['seven_day', 'Weekly limit'], ['seven_day_opus', 'Weekly Opus limit'], ['seven_day_sonnet', 'Weekly Sonnet limit']] as const

export function planLimits(limits: RateLimits): Map<string, Limit> {
  const found = new Map<string, Limit>()
  for (const [key, label] of WINDOWS) {
    const window: unknown = limits?.[key]
    if (!isRecord(window) || typeof window.utilization !== 'number') continue
    const resetsAt = typeof window.resets_at === 'string' ? Date.parse(window.resets_at) : undefined
    found.set(key, { label, usedPercent: Math.round(window.utilization), resetsAt })
  }
  return found
}

export interface FeatureParts {
  models: ModelInfo[]
  commands: SlashCommand[]
  agents: AgentInfo[]
  account?: AccountInfo
  terminalOnly?: string[]
  mcp?: McpServerInfo[]
  limits?: Limit[]
  actions?: ActionDescriptor[]
  /** Model in use, to tell whether auto mode works with it. */
  model?: string
  canBypass: boolean
}

export function buildFeatures(parts: FeatureParts): EngineFeatures {
  const { models } = parts
  const model = models.find((candidate) => candidate.value === (parts.model ?? 'default') || candidate.resolvedModel === parts.model)
  return {
    models: modelOptions(models),
    stances: stanceOptions({ autoMode: model?.supportsAutoMode ?? models.some((candidate) => candidate.supportsAutoMode), canBypass: parts.canBypass }),
    commands: commandOptions(parts.commands, parts.terminalOnly),
    actions: parts.actions ?? [],
    agents: parts.agents.map(({ name, description }) => ({ name, description: excerpt(description, 300) })),
    mcpServers: parts.mcp ?? [],
    account: parts.account && accountOf(parts.account),
    limits: parts.limits && parts.limits.length > 0 ? parts.limits : undefined,
  }
}

export function actionDescriptors({ servers, tasks }: { servers: McpServerInfo[]; tasks: Escort[] }): ActionDescriptor[] {
  const server = { name: 'server', label: 'Server', type: 'select' as const, required: true, options: servers.map(({ name, status }) => ({ value: name, label: `${name} (${status})` })) }
  const mcp: ActionDescriptor[] = servers.length === 0 ? [] : [
    { id: 'mcp-reconnect', label: 'Reconnect MCP server', short: 'Reconnect', description: 'Connect to a server again after it failed or changed', icon: 'plug', args: [server] },
    {
      id: 'mcp-toggle', label: 'Turn MCP server on or off', short: 'MCP', description: 'Decide whether Claude can use a server', icon: 'plug',
      args: [server, { name: 'enabled', label: 'On', type: 'boolean' }],
    },
  ]
  const stop: ActionDescriptor[] = tasks.length === 0 ? [] : [{
    id: 'stop-task', label: 'Stop background work', short: 'Stop task', description: 'Stop one subagent or background command, and leave the rest running', icon: 'stop',
    args: [{ name: 'task', label: 'Work', type: 'select', required: true, options: tasks.map(({ id, name, task }) => ({ value: id, label: `${name}: ${excerpt(task, 80)}` })) }],
  }]
  return [
    {
      id: 'compact', label: 'Compact conversation', short: 'Compact', description: 'Replace the conversation with a summary to free up context', icon: 'compact', needsIdle: true,
      args: [{ name: 'instructions', label: 'What to keep in mind', type: 'text', placeholder: 'Optional: what the summary should focus on' }],
    },
    {
      id: 'fork', label: 'Fork', description: 'Continue in a copy of this conversation with a second unit', icon: 'fork', needsIdle: true,
      args: [{ name: 'checkpoint', label: 'From just before', type: 'checkpoint' }],
    },
    {
      id: 'rewind', label: 'Rewind', description: 'Go back to just before one of your messages', icon: 'rewind', danger: true, needsIdle: true,
      args: [
        { name: 'checkpoint', label: 'Go back to before', type: 'checkpoint', required: true },
        {
          name: 'what', label: 'Take back', type: 'select', required: true,
          options: [
            { value: 'both', label: 'Conversation and file edits' },
            { value: 'conversation', label: 'Conversation only' },
            { value: 'files', label: 'File edits only' },
          ],
        },
      ],
    },
    { id: 'background', label: 'Move to background', short: 'Background', description: 'Let the running command or subagent carry on in the background', icon: 'background' },
    ...stop,
    { id: 'context', label: 'Context usage', short: 'Context', description: 'What fills the context window', icon: 'gauge' },
    { id: 'usage', label: 'Usage and cost', short: 'Usage', description: 'Tokens, cost and plan limits of this session', icon: 'gauge' },
    ...mcp,
    { id: 'reload', label: 'Reload plugins and skills', short: 'Reload', description: 'Pick up plugins, skills and agents changed on disk', icon: 'refresh', needsIdle: true },
    {
      id: 'rename', label: 'Rename session', short: 'Title', description: "The name shown in Claude Code's own list of sessions", icon: 'rename',
      args: [{ name: 'title', label: 'Name', type: 'text', required: true }],
    },
    { id: 'export', label: 'Export conversation', short: 'Export', description: 'The whole conversation as Markdown', icon: 'export' },
  ]
}
