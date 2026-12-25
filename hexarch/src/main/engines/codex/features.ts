import type { ActionDescriptor, CommandOption, EngineFeatures, McpServerInfo, ModelOption } from '@shared/types'
import { excerpt } from '@shared/util'
import { describeActions } from './actions'
import type { Account, CodexConfig, ConfigRequirements, McpStatus, Model, Page, RateLimits, Skill } from './protocol'
import type { CodexServer } from './server'
import type { CodexSession } from './session'
import { describeStances, type StanceSupport } from './stances'

/** What is the same for every session in a directory. */
export interface BaseFeatures {
  config: CodexConfig
  models: Model[]
  defaultModel?: string
  skills: Skill[]
  stances: StanceSupport
  account?: Account
  limits: RateLimits[]
}

const FRESH_MS = 60_000
const MCP_TIMEOUT_MS = 8_000

export class FeatureSource {
  private readonly server: CodexServer
  private readonly log: (message: string) => void
  /** Usage limits come with every response of the model, so they are kept up to date from there. */
  private readonly liveLimits = new Map<string, RateLimits>()
  private readonly cache = new Map<string, { at: number; value: Promise<BaseFeatures> }>()

  constructor(server: CodexServer, log: (message: string) => void) {
    this.server = server
    this.log = log
    server.onGlobal((method, params) => {
      if (method === 'account/rateLimits/updated') this.limitsUpdated((params as { rateLimits: RateLimits }).rateLimits)
      if (STALE_AFTER.has(method)) this.invalidate()
    })
  }

  invalidate(): void {
    this.cache.clear()
    this.liveLimits.clear()
  }

  /** Changes whenever the limits do, as far as they are shown. */
  get limitsKey(): string {
    return JSON.stringify([...this.liveLimits.values()].flatMap(describeLimits).map((limit) => [limit.label, Math.round(limit.usedPercent)]))
  }

  private limitsUpdated(limits: RateLimits): void {
    if (limits.primary || limits.secondary) this.liveLimits.set(limits.limitId ?? '', limits)
  }

  private limits(base: BaseFeatures): NonNullable<EngineFeatures['limits']> {
    const all = new Map([...base.limits.map((limits) => [limits.limitId ?? '', limits] as const), ...this.liveLimits])
    return [...all.values()].flatMap(describeLimits)
  }

  base(cwd: string): Promise<BaseFeatures> {
    const cached = this.cache.get(cwd)
    if (cached && Date.now() - cached.at < FRESH_MS) return cached.value
    const value = this.load(cwd)
    const entry = { at: Date.now(), value }
    this.cache.set(cwd, entry)
    value.catch(() => {
      if (this.cache.get(cwd) === entry) this.cache.delete(cwd)
    })
    return value
  }

  /** None of this reaches a model, so it costs nothing. */
  async features(cwd: string, session?: CodexSession): Promise<EngineFeatures> {
    const base = await this.base(cwd)
    const mcp = session ? await this.mcpStatus(session) : undefined
    const mcpServers = mcp ?? configuredServers(base.config)
    const actions: ActionDescriptor[] = session ? await describeActions(session, base, mcpServers) : []
    const limits = this.limits(base)
    return {
      models: modelOptions(base),
      stances: describeStances(base.stances),
      commands: [...(await this.slashCommands()), ...skillCommands(base.skills)],
      actions,
      agents: [],
      mcpServers,
      ...(base.account ? { account: describeAccount(base.account) } : {}),
      ...(limits.length ? { limits } : {}),
    }
  }

  private async load(cwd: string): Promise<BaseFeatures> {
    const [config, models, skills, modes, experimental, requirements, account] = await Promise.all([
      this.ask<{ config: CodexConfig }>('config/read', { cwd, includeLayers: false }),
      this.pages<Model>('model/list', { includeHidden: false }),
      this.ask<{ data: { cwd: string; skills: Skill[] }[] }>('skills/list', { cwds: [cwd] }),
      this.ask<{ data: { mode?: string | null }[] }>('collaborationMode/list', {}),
      this.pages<{ name: string; enabled: boolean }>('experimentalFeature/list', {}),
      this.ask<{ requirements: ConfigRequirements | null }>('configRequirements/read', undefined),
      this.ask<{ account: Account | null }>('account/read', { refreshToken: false }),
    ])
    const chatgpt = account?.account?.type === 'chatgpt'
    const limits = chatgpt ? await this.ask<{ rateLimits: RateLimits; rateLimitsByLimitId?: Record<string, RateLimits> | null }>('account/rateLimits/read', undefined) : undefined
    const own = config?.config ?? {}
    return {
      config: own,
      models,
      defaultModel: own.model ?? models.find((model) => model.isDefault)?.model,
      skills: (skills?.data ?? []).flatMap((entry) => entry.skills),
      stances: {
        planMode: (modes?.data ?? []).some((mode) => mode.mode === 'plan'),
        autoReview: experimental.some(({ name, enabled }) => name === 'guardian_approval' && enabled),
        requirements: requirements?.requirements,
      },
      ...(account?.account ? { account: account.account } : {}),
      limits: limits ? (limits.rateLimitsByLimitId ? Object.values(limits.rateLimitsByLimitId) : [limits.rateLimits]) : [],
    }
  }

  /** Undefined when the server cannot say: a single missing answer should not hide everything else. */
  private async ask<T>(method: string, params: object | undefined): Promise<T | undefined> {
    if (!(await this.server.supports(method))) return undefined
    try {
      return await this.server.request<T>(method, params)
    } catch (error) {
      this.log(`codex: ${method}: ${error instanceof Error ? error.message : String(error)}`)
      return undefined
    }
  }

  private async pages<T>(method: string, params: object): Promise<T[]> {
    const out: T[] = []
    let cursor: string | null | undefined
    do {
      const page: Page<T> | undefined = await this.ask<Page<T>>(method, { ...params, limit: 100, ...(cursor ? { cursor } : {}) })
      out.push(...(page?.data ?? []))
      cursor = page?.nextCursor
    } while (cursor)
    return out
  }

  /** Asked per thread, which reports on the servers it already runs instead of starting new ones. */
  private async mcpStatus(session: CodexSession): Promise<McpServerInfo[] | undefined> {
    if (!(await this.server.supports('mcpServerStatus/list'))) return undefined
    try {
      const { data } = await session.call<Page<McpStatus>>('mcpServerStatus/list', { limit: 100, detail: 'toolsAndAuthOnly' }, MCP_TIMEOUT_MS)
      return data.map(describeServer)
    } catch {
      return undefined
    }
  }

  private async slashCommands(): Promise<CommandOption[]> {
    const all: [string, CommandOption][] = [
      ['thread/compact/start', { name: '/compact', description: 'Summarize the conversation to free up context' }],
      ['review/start', { name: '/review', description: 'Review the uncommitted changes, or what you describe', argumentHint: '[what to review]' }],
      ['thread/goal/set', { name: '/goal', description: 'Keep working until a goal is reached', argumentHint: '<goal> | clear' }],
    ]
    const known = await Promise.all(all.map(async ([method, command]) => ((await this.server.supports(method)) ? command : undefined)))
    return known.filter((command) => command !== undefined)
  }
}

const STALE_AFTER = new Set(['skills/changed', 'account/updated', 'account/login/completed'])

function modelOptions({ models, defaultModel }: BaseFeatures): ModelOption[] {
  const options = models
    .filter((model) => !model.hidden)
    .map((model): ModelOption => {
      const id = model.model ?? model.id
      const efforts = model.supportedReasoningEfforts?.map((effort) => effort.reasoningEffort)
      return {
        id,
        name: model.displayName || id,
        ...(model.description ? { description: model.description } : {}),
        ...(efforts?.length ? { efforts } : {}),
        ...(id === defaultModel ? { isDefault: true } : {}),
      }
    })
  // The user's configuration can name a model that the list does not have, such as one of another provider.
  if (defaultModel && !options.some((option) => option.isDefault)) options.unshift({ id: defaultModel, name: defaultModel, description: 'From your Codex configuration', isDefault: true })
  return options
}

const skillCommands = (skills: Skill[]): CommandOption[] =>
  skills
    .filter((skill) => skill.enabled !== false)
    .map((skill) => ({ name: `$${skill.name}`, description: excerpt(skill.interface?.shortDescription || skill.shortDescription || skill.description || 'Skill', 160) }))

const configuredServers = ({ mcp_servers: servers }: CodexConfig): McpServerInfo[] =>
  Object.entries(servers ?? {}).map(([name, server]) => ({ name, status: server?.enabled === false ? 'disabled' : 'pending' }))

function describeServer({ name, runtimeStatus, authStatus, tools, toolsError }: McpStatus): McpServerInfo {
  const count = Object.keys(tools ?? {}).length
  const status = authStatus === 'notLoggedIn' ? 'needs-auth' : (RUNTIME_STATUS[runtimeStatus ?? ''] ?? (count ? 'connected' : 'pending'))
  return { name, status, ...(count ? { tools: count } : {}), ...(toolsError ? { error: toolsError } : {}) }
}

const RUNTIME_STATUS: Record<string, McpServerInfo['status'] | undefined> = {
  connected: 'connected',
  notStarted: 'pending',
  starting: 'pending',
  authenticationRequired: 'needs-auth',
  failed: 'failed',
  cancelled: 'failed',
  disabled: 'disabled',
}

export function describeAccount({ type, email, planType }: Account): NonNullable<EngineFeatures['account']> {
  const label = email ?? (type === 'apiKey' ? 'API key' : type === 'amazonBedrock' ? 'Amazon Bedrock' : 'ChatGPT')
  return { label, ...(planType && planType !== 'unknown' ? { plan: planType } : {}) }
}

export function describeLimits({ limitName, primary, secondary }: RateLimits): NonNullable<EngineFeatures['limits']> {
  return [primary, secondary].flatMap((window) => {
    if (!window) return []
    const label = [limitName, windowName(window.windowDurationMins)].filter(Boolean).join(', ')
    // Seconds in the protocol.
    return [{ label, usedPercent: window.usedPercent, ...(window.resetsAt ? { resetsAt: window.resetsAt * 1000 } : {}) }]
  })
}

function windowName(minutes: number | null | undefined): string {
  if (!minutes) return 'Usage limit'
  if (minutes === 10_080) return 'Weekly limit'
  if (minutes >= 1440) return `${Math.round(minutes / 1440)}-day limit`
  return minutes >= 60 ? `${Math.round(minutes / 60)}-hour limit` : `${minutes}-minute limit`
}
