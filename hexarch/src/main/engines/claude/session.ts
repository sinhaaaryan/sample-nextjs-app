import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import type {
  CanUseTool, ElicitationResult, McpServerStatus, OnElicitation, Options, PermissionResult, Query, SDKControlInitializeResponse, SDKMessage,
  SDKResultMessage, SessionMessage,
} from '@anthropic-ai/claude-agent-sdk'
import type { EngineEvent, EngineSession, EngineSink, OpenOptions, OrderInput } from '@shared/engine'
import type { ActionResult, EngineFeatures, McpServerInfo, RequestResponse, Todo, UnitConfig } from '@shared/types'
import { linkTarget, onDisk } from '../files'
import { Coalescer } from './coalesce'
import { canBypassPermissions } from './env'
import { describeCrash, GONE, resultError } from './errors'
import { actionDescriptors, buildFeatures, mcpServers, modelOptionFor, planLimits } from './features'
import { readHistory, toMarkdown } from './history'
import { InputQueue, userMessage, within } from './input'
import {
  denial, formRequest, formResult, permissionRequest, permissionResult, planRequest, planResult, questionRequest, questionResult, type AskOptions,
} from './permissions'
import { contextReport, usageReport } from './reports'
import { RequestBoard } from './requests'
import type { ClaudeSdk } from './sdk'
import { modeOf, stanceOf } from './stance'
import { filePath, str, toolKind, type ToolInput } from './tools'
import { Translator } from './translate'
import { TurnTracker, type TurnEvent } from './turns'
import { UsageMeter } from './usage'

const START_TIMEOUT = 90_000
const CONTROL_TIMEOUT = 30_000
const INTERRUPT_TIMEOUT = 10_000
/** How long an interrupted turn may take to report its end before it is declared over. */
const RESULT_GRACE = 5_000
/** Stops waiting for a turn that should follow a result, on versions that do not report being idle. */
const HOLD_LIMIT = 10_000
const CLOSE_GRACE = 6_000

export interface Launch {
  binary: string
  env: Record<string, string>
}

export interface SessionContext {
  sdk: ClaudeSdk
  log(message: string): void
  launch(): Promise<Launch>
  /** Told whenever features were read, so that the next unit in the same project can start from them. */
  onFeatures(cwd: string, features: EngineFeatures): void
}

/** One Claude Code process. Rewinding replaces it while the session lives on. */
interface Run {
  query: Query
  input: InputQueue
  stderr: string
  /** Its end is expected, or reported by whoever is waiting for it. */
  quiet: boolean
  over: boolean
  done: Promise<void>
  init?: SDKControlInitializeResponse
}

interface Resume {
  sessionId: string
  /** Leaves out everything after this message. */
  at?: string
  todos?: Todo[]
}

export class ClaudeSession implements EngineSession {
  private id: string | undefined
  private run: Run | undefined
  private closed = false
  private config: UnitConfig
  private env: Record<string, string> = {}

  private readonly cwd: string
  private readonly out: Coalescer
  private readonly emit: EngineSink
  private readonly turns = new TurnTracker()
  private readonly requests: RequestBoard
  private translator: Translator
  private servers: McpServerInfo[] = []
  private terminalOnly: string[] = []
  private holdTimer: NodeJS.Timeout | undefined
  private turnCount = 0
  private onTurnEnd: (() => void)[] = []
  /** Set while the conversation was cut back but nothing new has been said, so disk still has the longer one. */
  private rewoundTo: string | undefined
  /** A session that ends where the conversation was cut back, for whoever resumes it before anything new is said. */
  private standIn: string | undefined

  constructor(private readonly options: OpenOptions, private readonly context: SessionContext, sink: EngineSink) {
    this.cwd = options.cwd
    this.config = { ...options.config }
    this.out = new Coalescer(sink)
    this.emit = (event) => this.out.push(event)
    this.requests = new RequestBoard(this.emit)
    this.translator = this.newTranslator(new UsageMeter(true))
  }

  get sessionId(): string | undefined {
    return this.id
  }

  /* ---------------------------------------------------------- lifecycle */

  async start(): Promise<void> {
    const { resume } = this.options
    if (!resume) return this.launch()
    const messages = await this.storedMessages(resume).catch(() => [])
    try {
      await this.launch({ sessionId: resume, todos: readHistory(messages, this.cwd).todos })
    } catch (error) {
      if (!(error instanceof Error && error.message === GONE)) throw error
      await this.startOver()
      this.emit(this.translator.notice(randomUUID(), 'warning', 'Claude Code no longer has the earlier conversation, so this is a new one.'))
      return
    }
    this.id = resume
    this.emit({ type: 'session', sessionId: resume })
  }

  /** Begins an empty conversation. It gets its id now, because Claude Code only tells once something was said. */
  private async startOver(): Promise<void> {
    this.id = randomUUID()
    await this.launch(undefined, this.id)
    this.emit({ type: 'session', sessionId: this.id })
  }

  private async launch(resume?: Resume, sessionId?: string): Promise<void> {
    const { binary, env } = await this.context.launch()
    this.env = env
    const usage = new UsageMeter(!resume)
    this.translator = this.newTranslator(usage, resume?.todos)
    if (resume?.todos) this.emit({ type: 'todos', todos: resume.todos })

    const input = new InputQueue()
    const run: Run = { input, stderr: '', quiet: true, over: false, done: Promise.resolve(), query: undefined as unknown as Query }
    this.run = run
    try {
      run.query = this.context.sdk.query({ prompt: input, options: { ...this.queryOptions(run, binary, resume), sessionId } })
      run.done = this.consume(run)
      run.init = await within(run.query.initializationResult(), START_TIMEOUT, 'Claude Code did not start in time.')
      if (resume) {
        // Totals of a resumed conversation go on from where they were; what was spent before is not spent again.
        const { session } = await within(run.query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }), CONTROL_TIMEOUT, 'timeout')
          .catch(() => ({ session: undefined }))
        if (session) usage.baseline(session.model_usage, session.total_cost_usd)
      }
    } catch (error) {
      await this.stop(run)
      throw new Error(describeCrash(error, run.stderr), { cause: error })
    }
    if (this.closed) {
      await this.stop(run)
      throw new Error('The session was closed while it was starting.')
    }
    if (run.over) throw new Error(describeCrash(undefined, run.stderr))
    run.quiet = false
    void this.refreshContext()
    void this.refreshServers()
  }

  private queryOptions(run: Run, binary: string, resume: Resume | undefined): Options {
    const { model, effort, stance } = this.config
    const bypass = canBypassPermissions(this.env)
    if (stance === 'full' && !bypass) throw new Error('Claude Code does not run without permission checks as root.')
    return {
      cwd: this.cwd,
      env: this.env,
      pathToClaudeCodeExecutable: binary,
      systemPrompt: { type: 'preset', preset: 'claude_code' },
      tools: { type: 'preset', preset: 'claude_code' },
      settingSources: ['user', 'project', 'local'],
      model: modelArgument(model),
      effort: effort as Options['effort'],
      permissionMode: modeOf(stance),
      // Without this at launch, switching to 'full' later is refused.
      allowDangerouslySkipPermissions: bypass,
      askWhenAutoModeCannotCheck: true,
      includePartialMessages: true,
      forwardSubagentText: true,
      agentProgressSummaries: true,
      promptSuggestions: true,
      enableFileCheckpointing: true,
      perTaskStopAffordance: true,
      // As a flag rather than through `thinking`, which would override the user's own thinking settings.
      extraArgs: { 'thinking-display': 'summarized' },
      ...(resume ? { resume: resume.sessionId, resumeSessionAt: resume.at } : { title: this.options.title }),
      canUseTool: this.canUseTool,
      onElicitation: this.onElicitation,
      stderr: (data) => {
        run.stderr = (run.stderr + data).slice(-4000)
        this.context.log(`claude [${this.options.unitId}]: ${data.trimEnd()}`)
      },
    }
  }

  private newTranslator(usage: UsageMeter, todos?: Todo[]): Translator {
    const translator = new Translator({
      cwd: this.cwd, usage, todos,
      modelOption: (model) => modelOptionFor(this.run?.init?.models ?? [], model, this.config.model ?? 'default'),
    })
    translator.configured({ stance: this.config.stance })
    return translator
  }

  private async consume(run: Run): Promise<void> {
    let failure: unknown
    try {
      for await (const message of run.query) if (this.run === run && !this.closed) this.handle(message)
    } catch (error) {
      failure = error
    }
    run.over = true
    if (this.run === run && !run.quiet && !this.closed) this.finish(describeCrash(failure, run.stderr))
  }

  /** Ends everything that is open, in the order the contract asks for. */
  private finish(error?: string): void {
    this.closed = true
    this.requests.cancel()
    clearTimeout(this.holdTimer)
    this.emitAll(this.translator.settle(true))
    this.endTurn(this.turns.force(error === undefined ? 'interrupted' : 'error', error))
    this.emit({ type: 'closed', error })
    this.out.flush()
  }

  private async stop(run: Run): Promise<void> {
    run.quiet = true
    run.input.end()
    run.query?.close()
    await within(run.done, CLOSE_GRACE, 'timeout').catch(() => this.context.log(`claude [${this.options.unitId}]: process was slow to exit`))
  }

  async close(): Promise<void> {
    if (this.closed) return
    const { run } = this
    if (run) run.quiet = true
    this.finish()
    if (run) await this.stop(run)
  }

  /* ----------------------------------------------------------- messages */

  private handle(message: SDKMessage): void {
    if (message.type === 'system') {
      switch (message.subtype) {
        case 'init':
          this.id = message.session_id
          void this.dropStandIn()
          this.terminalOnly = message.terminal_slash_commands ?? []
          clearTimeout(this.holdTimer)
          this.beginTurn(this.turns.announced())
          break
        case 'session_state_changed':
          if (message.state === 'idle') this.endTurn(this.turns.idle())
          else this.turns.running()
          break
        case 'commands_changed':
          if (this.run?.init) this.run.init.commands = message.commands
          this.emit({ type: 'features-changed' })
          break
        case 'elicitation_complete':
          this.requests.cancel((request) => request.kind === 'form' && request.id === `url:${message.elicitation_id}`)
          break
      }
    }
    this.emitAll(this.translator.translate(message))
    if (message.type === 'result') this.handleResult(message)
  }

  private handleResult(message: SDKResultMessage): void {
    this.endTurn(this.turns.result(message, resultError(message, this.translator.error)))
    if (this.turns.holding) {
      clearTimeout(this.holdTimer)
      this.holdTimer = setTimeout(() => this.endTurn(this.turns.idle()), HOLD_LIMIT)
    }
    void this.refreshContext()
  }

  private emitAll(events: EngineEvent[]): void {
    for (const event of events) {
      // A process started later, to rewind, has to go on with what the engine changed.
      if (event.type === 'config') Object.assign(this.config, event.patch)
      this.emit(event)
    }
  }

  private beginTurn(events: TurnEvent[]): void {
    if (events.length === 0) return
    this.turnCount++
    this.translator.turnStarted()
    this.emitAll(events)
  }

  private endTurn(events: TurnEvent[]): void {
    if (events.length === 0) return
    clearTimeout(this.holdTimer)
    const background = new Set(this.translator.runningTasks.map((task) => task.id))
    this.emitAll(this.translator.settle())
    // Only subagents in the background can still be waiting for an answer now.
    this.requests.cancel((request) => !request.escortId || !background.has(request.escortId))
    this.emitAll(events)
    for (const done of this.onTurnEnd.splice(0)) done()
  }

  private async refreshContext(): Promise<void> {
    const { run } = this
    if (!run) return
    try {
      const usage = await run.query.getContextUsage({ detail: 'summary' })
      if (this.run !== run || this.closed || usage.maxTokens <= 0) return
      this.translator.setWindow(usage.maxTokens)
      this.emit({ type: 'context', context: { used: usage.totalTokens, window: usage.maxTokens } })
    } catch (error) {
      if (!this.closed) this.context.log(`claude: no context usage: ${String(error)}`)
    }
  }

  private async refreshServers(): Promise<void> {
    const { run } = this
    if (!run) return
    const status = await within(run.query.mcpServerStatus(), CONTROL_TIMEOUT, 'timeout').catch((): McpServerStatus[] => [])
    if (this.run === run) this.servers = mcpServers(status)
  }

  /* ------------------------------------------------------------- orders */

  async send(input: OrderInput): Promise<void> {
    this.deliver(input)
  }

  private deliver(input: OrderInput): void {
    const run = this.live()
    this.rewoundTo = undefined
    const steering = this.turns.active
    this.beginTurn(this.turns.sent(input.id))
    run.input.push(userMessage(input, steering))
  }

  private say(text: string): void {
    this.deliver({ id: randomUUID(), text })
  }

  async interrupt(): Promise<void> {
    if (!this.turns.active) return
    const run = this.live()
    const turn = this.turnCount
    const ended = new Promise<void>((resolve) => this.onTurnEnd.push(resolve))
    this.turns.interrupting()
    let queued: string[] = []
    try {
      queued = (await within(run.query.interrupt(), INTERRUPT_TIMEOUT, 'timeout'))?.still_queued ?? []
    } catch (error) {
      if (this.closed) return
      this.context.log(`claude: interrupt failed: ${String(error)}`)
      this.finish('Claude Code did not react to the interrupt and was stopped. The next order resumes the conversation.')
      await this.stop(run)
      return
    }
    await within(ended, RESULT_GRACE, 'timeout').catch(() => {})
    if (this.turns.active && this.turnCount === turn) this.endTurn(this.turns.force('interrupted', undefined, queued))
  }

  async respond(requestId: string, response: RequestResponse): Promise<void> {
    this.requests.answer(requestId, response)
  }

  async configure(patch: Partial<UnitConfig>): Promise<void> {
    const { query } = this.live()
    if ('model' in patch && patch.model !== this.config.model) {
      await query.setModel(modelArgument(patch.model))
      this.config.model = patch.model
      this.translator.configured({ model: patch.model })
    }
    if ('effort' in patch && patch.effort !== this.config.effort) {
      await query.applyFlagSettings({ effortLevel: (patch.effort ?? null) as Options['effort'] | null })
      this.config.effort = patch.effort
    }
    if (patch.stance) await this.changeStance(patch.stance)
  }

  private async changeStance(stance: UnitConfig['stance']): Promise<void> {
    if (stance === 'full' && !canBypassPermissions(this.env)) throw new Error('Claude Code does not run without permission checks as root.')
    const before = this.config.stance
    // Told first, because the engine reports the change before it answers.
    this.translator.configured({ stance })
    try {
      const answer = await this.live().query.setPermissionMode(modeOf(stance))
      const actual = answer?.mode ? stanceOf(answer.mode) : stance
      this.config.stance = actual
      if (actual !== stance) {
        this.translator.configured({ stance: actual })
        this.emit({ type: 'config', patch: { stance: actual } })
      }
    } catch (error) {
      this.translator.configured({ stance: before })
      throw error
    }
  }

  private live(): Run {
    if (this.closed || !this.run?.init) throw new Error('This Claude Code session is closed.')
    if (this.run.quiet) throw new Error('Claude Code is restarting. Try again in a moment.')
    return this.run
  }

  /* ----------------------------------------------------------- requests */

  private readonly canUseTool: CanUseTool = async (name, input, { signal, ...ask }) => {
    const cancelled = denial('The request was withdrawn.')
    const result = await this.askUser(name, input, ask, signal, cancelled)
    if (result.behavior === 'deny' && result !== cancelled) this.translator.markDenied(ask.toolUseID)
    return result
  }

  private async askUser(name: string, input: ToolInput, ask: AskOptions, signal: AbortSignal, cancelled: PermissionResult): Promise<PermissionResult> {
    if (this.closed) return cancelled
    const now = Date.now()
    const { requestId: id, agentID: escortId } = ask
    if (name === 'AskUserQuestion') {
      const request = questionRequest(input, id, now, escortId)
      if (request) return this.requests.ask(request, signal, (response) => questionResult(request.questions, input, response), cancelled)
    }
    if (name === 'ExitPlanMode') {
      return this.requests.ask(planRequest(input, id, now, escortId), signal, (response) => this.withGuidance(planResult(response), response), cancelled)
    }
    const kind = toolKind(name)
    const path = kind === 'edit' || kind === 'read' ? filePath(input) : undefined
    const { text: current, hidden } = path && kind === 'edit' ? onDisk(resolve(this.cwd, path)) : { text: undefined }
    const target = path && linkTarget(path, this.cwd)
    const request = permissionRequest(name, input, ask, { cwd: this.cwd, now, escortId, current, hidden, target })
    return this.requests.ask(request, signal, (response) => this.withGuidance(permissionResult(request, response, ask.suggestions), response), cancelled)
  }

  /**
   * A refusal carries its message to Claude; with an approval it has to be a message of its own. If that cannot
   * be sent, this throws and the request stays open.
   */
  private withGuidance(result: PermissionResult, { message }: RequestResponse): PermissionResult {
    if (result.behavior === 'allow' && message?.trim()) this.say(message.trim())
    return result
  }

  private readonly onElicitation: OnElicitation = (asked, { signal, requestId }) => {
    if (this.closed) return Promise.resolve({ action: 'cancel' })
    const id = asked.elicitationId ? `url:${asked.elicitationId}` : requestId
    return this.requests.ask<ElicitationResult>(formRequest(asked, id, Date.now()), signal, formResult, { action: 'cancel' })
  }

  /* ----------------------------------------------------------- features */

  async features(): Promise<EngineFeatures> {
    const { query, init } = this.live()
    const [, usage] = await Promise.all([
      this.refreshServers(),
      within(query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }), CONTROL_TIMEOUT, 'timeout').catch(() => undefined),
    ])
    const limits = new Map([...this.translator.limits, ...planLimits(usage?.rate_limits ?? null)])
    const features = buildFeatures({
      models: init?.models ?? [],
      commands: init?.commands ?? [],
      agents: init?.agents ?? [],
      account: init?.account,
      terminalOnly: this.terminalOnly,
      mcp: this.servers,
      limits: [...limits.values()],
      actions: actionDescriptors({ servers: this.servers, tasks: this.translator.runningTasks }),
      model: this.config.model,
      canBypass: canBypassPermissions(this.env),
    })
    this.context.onFeatures(this.cwd, features)
    return features
  }

  /* ------------------------------------------------------------ actions */

  async act(actionId: string, args: Record<string, string | boolean>): Promise<ActionResult> {
    const { query } = this.live()
    const text = (name: string): string | undefined => str(args[name])?.trim() || undefined
    const needed = (name: string, what: string): string => {
      const value = text(name)
      if (!value) throw new Error(`Choose ${what} first.`)
      return value
    }
    switch (actionId) {
      case 'compact':
        this.idleOnly()
        this.say(['/compact', text('instructions')].filter(Boolean).join(' '))
        return { message: 'Compacting the conversation' }
      case 'fork':
        this.idleOnly()
        return this.fork(text('checkpoint'))
      case 'rewind':
        this.idleOnly()
        return this.rewind(needed('checkpoint', 'a message to go back to'), text('what') ?? 'both')
      case 'background': {
        // One by one: asked for everything at once, Claude Code says yes even if nothing moved.
        const moved = await Promise.all(this.translator.waitingFor.map((id) => query.backgroundTasks(id)))
        if (!moved.includes(true)) throw new Error('Nothing is running that could move to the background. A command has to run for a few seconds first.')
        return { message: 'Moved to the background' }
      }
      case 'stop-task':
        await query.stopTask(needed('task', 'what to stop'))
        return { message: 'Stopped' }
      case 'context':
        return { markdown: contextReport(await within(query.getContextUsage(), CONTROL_TIMEOUT, 'Claude Code took too long to answer.')) }
      case 'usage':
        return { markdown: usageReport(await within(query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }), CONTROL_TIMEOUT, 'Claude Code took too long to answer.')) }
      case 'mcp-reconnect': {
        const server = needed('server', 'a server')
        await query.reconnectMcpServer(server)
        return this.serversChanged(`Reconnected ${server}`)
      }
      case 'mcp-toggle': {
        const server = needed('server', 'a server')
        const enabled = args.enabled === true || args.enabled === 'true'
        await query.toggleMcpServer(server, enabled)
        return this.serversChanged(`Turned ${server} ${enabled ? 'on' : 'off'}`)
      }
      case 'reload':
        this.idleOnly()
        return this.reload()
      case 'rename': {
        const title = needed('title', 'a name')
        await this.context.sdk.renameSession(this.stored(), title, { dir: this.cwd })
        return { message: `Renamed to ${title}` }
      }
      case 'export': {
        const { items } = await this.context.sdk.history(this.stored(), this.cwd)
        const info = await this.context.sdk.getSessionInfo(this.stored(), { dir: this.cwd })
        return { markdown: toMarkdown(items, info?.summary ?? 'Conversation') }
      }
      default:
        throw new Error(`Claude Code has no action called ${actionId}.`)
    }
  }

  private idleOnly(): void {
    if (this.turns.active) throw new Error('Wait until Claude is done, or interrupt it first.')
  }

  private stored(): string {
    if (!this.id) throw new Error('This conversation has not started yet.')
    return this.id
  }

  private async serversChanged(message: string): Promise<ActionResult> {
    await this.refreshServers()
    this.emit({ type: 'features-changed' })
    return { message }
  }

  private async reload(): Promise<ActionResult> {
    const { query, init } = this.live()
    const plugins = await query.reloadPlugins()
    const { skills } = await query.reloadSkills()
    if (init) Object.assign(init, { commands: plugins.commands, agents: plugins.agents })
    this.servers = mcpServers(plugins.mcpServers)
    this.emit({ type: 'features-changed' })
    const failed = plugins.error_count > 0 ? `, ${plugins.error_count} could not be loaded` : ''
    return { message: `Reloaded ${plugins.plugins.length} plugins and ${skills.length} skills${failed}` }
  }

  private storedMessages(sessionId: string): Promise<SessionMessage[]> {
    return this.context.sdk.getSessionMessages(sessionId, { dir: this.cwd, includeSystemMessages: true })
  }

  /** What came before one of the user's messages. */
  private async before(checkpoint: string): Promise<SessionMessage[]> {
    const messages = await this.storedMessages(this.stored())
    const index = messages.findIndex((message) => message.uuid === checkpoint)
    if (index < 0) throw new Error('Claude Code does not have this message in its current conversation, for example because it was compacted.')
    return messages.slice(0, index)
  }

  private async fork(checkpoint: string | undefined): Promise<ActionResult> {
    let upToMessageId = this.rewoundTo
    if (checkpoint) {
      upToMessageId = (await this.before(checkpoint)).at(-1)?.uuid
      if (!upToMessageId) throw new Error('There is nothing before the first message. Start a new unit instead.')
    }
    const { sessionId } = await this.context.sdk.forkSession(this.stored(), { dir: this.cwd, upToMessageId })
    return { message: 'Forked the conversation', forkedSessionId: sessionId }
  }

  private async rewind(checkpoint: string, what: string): Promise<ActionResult> {
    const { query } = this.live()
    const sessionId = this.stored()
    const kept = what === 'files' ? undefined : await this.before(checkpoint)
    let files = ''
    if (what !== 'conversation') {
      // Only a dry run says which files it is about.
      const preview = await query.rewindFiles(checkpoint, { dryRun: true })
      const result = preview.canRewind ? await query.rewindFiles(checkpoint) : preview
      if (!result.canRewind) throw new Error(`The files cannot be restored to that point${result.error ? `: ${result.error}` : '.'}`)
      const count = preview.filesChanged?.length ?? 0
      files = count === 0 ? 'No files to restore' : `Restored ${count} file${count === 1 ? '' : 's'}`
      if (result.skippedLinks) files += ` (${result.skippedLinks} left as they are)`
    }
    if (!kept) return { message: files }
    await this.restart(sessionId, kept)
    return { message: [files, 'Took back the conversation'].filter(Boolean).join('. '), rewoundToItemId: checkpoint }
  }

  /** Cutting a conversation short is only possible at launch, so the process is replaced. */
  private async restart(sessionId: string, kept: SessionMessage[]): Promise<void> {
    const old = this.live()
    const last = kept.at(-1)
    this.requests.cancel()
    this.emitAll(this.translator.settle(true))
    await this.stop(old)
    try {
      if (last) await this.launch({ sessionId, at: last.uuid, todos: readHistory(kept, this.cwd).todos })
      else await this.startOver()
    } catch (error) {
      if (!this.closed) this.finish(error instanceof Error ? error.message : String(error))
      throw error
    }
    this.rewoundTo = last?.uuid
    if (last) return this.leaveStandIn(sessionId, last.uuid)
    this.emit({ type: 'todos', todos: [] })
    await this.dropStandIn()
  }

  /**
   * Resuming the session from disk would bring back what the user took out, so the realm is given a copy that
   * ends at the right message. This process goes on in the original: a copy has other message ids, which would
   * put an end to rewinding any further, and no record of file edits.
   */
  private async leaveStandIn(sessionId: string, last: string): Promise<void> {
    const { sdk, log } = this.context
    try {
      const info = await sdk.getSessionInfo(sessionId, { dir: this.cwd }).catch(() => undefined)
      const copy = await sdk.forkSession(sessionId, { dir: this.cwd, upToMessageId: last, title: info?.customTitle ?? info?.summary })
      const outdated = this.standIn
      this.standIn = copy.sessionId
      this.emit({ type: 'session', sessionId: copy.sessionId })
      if (outdated) await sdk.deleteSession(outdated, { dir: this.cwd })
    } catch (error) {
      log(`claude: could not replace the copy of a conversation that was cut back: ${String(error)}`)
    }
  }

  private async dropStandIn(): Promise<void> {
    const { standIn } = this
    this.standIn = undefined
    if (standIn) await this.context.sdk.deleteSession(standIn, { dir: this.cwd }).catch((error: unknown) => this.context.log(`claude: could not delete a copy: ${String(error)}`))
  }
}

const modelArgument = (model: string | undefined): string | undefined => (model === 'default' ? undefined : model)
