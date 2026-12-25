import { spawn, type ChildProcess } from 'node:child_process'
import { homedir } from 'node:os'
import { stripVTControlCharacters } from 'node:util'
import type { RequestId, Thread } from './protocol'
import { Rpc, RpcError } from './rpc'

export interface CodexDeps {
  resolveBinary(): Promise<string | undefined>
  env(): Promise<Record<string, string>>
  log(message: string): void
}

/** Receives everything about the threads routed to it: its own and those of its subagents. */
export interface ThreadHandler {
  onNotification(method: string, params: unknown, threadId: string | undefined): void
  onRequest(id: RequestId, method: string, params: unknown, threadId: string): void
  /** A thread was found to descend from one this handler already has. */
  onAdopted(thread: Thread): void
  /** The process died; nothing more will arrive and nothing can be answered. */
  onDied(error: Error): void
}

type Message = { method: string; params: unknown; id?: RequestId }

interface Connection {
  rpc: Rpc
  process: ChildProcess
  /** Undefined when this version's error message did not reveal them. */
  methods: Set<string> | undefined
  handlers: Map<string, ThreadHandler>
  /** Messages for threads nobody has claimed yet, kept until it is known whose they are. */
  orphans: Map<string, Message[]>
  retired: Set<string>
}

/** Assumed to exist when the server does not tell which methods it has. All are in the stable protocol. */
const STABLE_METHODS = new Set([
  'thread/start', 'thread/resume', 'thread/fork', 'thread/archive', 'thread/unarchive', 'thread/unsubscribe', 'thread/name/set',
  'thread/compact/start', 'thread/shellCommand', 'thread/list', 'thread/read', 'turn/start', 'turn/steer', 'turn/interrupt',
  'review/start', 'model/list', 'skills/list', 'mcpServerStatus/list', 'mcpServer/oauth/login', 'config/mcpServer/reload',
  'account/read', 'account/login/start', 'account/logout', 'account/rateLimits/read', 'config/read',
])

/** For requests that may start MCP servers or load a long history. */
export const SLOW_MS = 90_000
const START_TIMEOUT_MS = 30_000
/** How long messages wait for a session to claim their thread. */
const CLAIM_MS = 2_000
const STDERR_KEPT = 4_000

/**
 * The one `codex app-server` process that serves every thread. It starts on the first request and again on
 * the first request after it died.
 */
export class CodexServer {
  private readonly deps: CodexDeps
  private readonly listeners = new Set<(method: string, params: unknown) => void>()
  private current: Promise<Connection> | undefined
  private live: Connection | undefined
  private disposed = false

  constructor(deps: CodexDeps) {
    this.deps = deps
  }

  async request<T>(method: string, params?: unknown, timeoutMs?: number): Promise<T> {
    return (await this.connect()).rpc.request<T>(method, params, timeoutMs)
  }

  /** Whether the connected version has a method. Starts the server if needed. */
  async supports(method: string): Promise<boolean> {
    const { methods } = await this.connect()
    return (methods ?? STABLE_METHODS).has(method)
  }

  respond(id: RequestId, result: unknown): void {
    this.live?.rpc.respond(id, result)
  }

  respondError(id: RequestId, message: string): void {
    this.live?.rpc.respondError(id, message)
  }

  /** Notifications that concern no particular thread. Returns the unsubscribe function. */
  onGlobal(listener: (method: string, params: unknown) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  isAttached(threadId: string): boolean {
    return this.live?.handlers.has(threadId) ?? false
  }

  /** Routes a thread to a handler, starting with what arrived before it was claimed. */
  attach(threadId: string, handler: ThreadHandler): void {
    const connection = this.live
    if (!connection) throw new Error('Codex stopped while the session was being opened.')
    connection.retired.delete(threadId)
    connection.handlers.set(threadId, handler)
    const early = connection.orphans.get(threadId) ?? []
    connection.orphans.delete(threadId)
    for (const message of early) this.deliver(connection, handler, threadId, message)
  }

  /** Stops routing every thread of a handler. What still arrives for them is dropped. */
  detach(handler: ThreadHandler): void {
    const connection = this.live
    if (!connection) return
    for (const [threadId, owner] of connection.handlers) {
      if (owner !== handler) continue
      connection.handlers.delete(threadId)
      connection.retired.add(threadId)
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    const connection = await this.current?.catch(() => undefined)
    if (!connection) return
    const { process: child } = connection
    if (child.exitCode !== null || child.signalCode !== null) return
    await new Promise<void>((resolve) => {
      const force = setTimeout(() => child.kill('SIGKILL'), 3_000)
      child.once('exit', () => {
        clearTimeout(force)
        resolve()
      })
      // The npm launcher passes signals on, but closing stdin stops the real server in any case.
      child.stdin?.end()
      child.kill('SIGTERM')
    })
  }

  private connect(): Promise<Connection> {
    if (this.disposed) return Promise.reject(new Error('Codex has been shut down.'))
    if (!this.current) {
      const starting = this.start()
      this.current = starting
      starting.catch(() => {
        if (this.current === starting) this.current = undefined
      })
    }
    return this.current
  }

  private async start(): Promise<Connection> {
    const [binary, env] = await Promise.all([this.deps.resolveBinary(), this.deps.env()])
    if (!binary) throw new Error('Codex is not installed.')
    const child = spawn(binary, ['app-server'], { cwd: homedir(), env, stdio: ['pipe', 'pipe', 'pipe'] })

    let stderr = ''
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr = (stderr + stripVTControlCharacters(chunk)).slice(-STDERR_KEPT)
    })
    const rpc = new Rpc({
      send: (line) => void child.stdin.write(line),
      notification: (method, params) => this.route(connection, { method, params }),
      request: (id, method, params) => this.route(connection, { method, params, id }),
      garbage: (line) => this.deps.log(`codex: unreadable output: ${line.slice(0, 200)}`),
    })
    const connection: Connection = { rpc, process: child, methods: undefined, handlers: new Map(), orphans: new Map(), retired: new Set() }
    this.live = connection

    const stopped = (reason: string) => {
      const error = new Error(this.disposed ? 'Codex was shut down.' : [reason, lastLine(stderr)].filter(Boolean).join(' '))
      rpc.fail(error)
      if (this.live !== connection) return
      this.live = undefined
      this.current = undefined
      // With the npm launcher the real server can outlive the process that was started; this ends it.
      child.stdin.destroy()
      if (!this.disposed) this.deps.log(`codex: ${error.message}`)
      const handlers = new Set(connection.handlers.values())
      connection.handlers.clear()
      for (const handler of handlers) handler.onDied(error)
    }
    child.stdin.on('error', () => {}) // EPIPE; 'exit' reports it properly.
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => rpc.receive(chunk))
    child.once('error', (error) => stopped(`Codex could not be started: ${error.message}.`))
    child.once('exit', (code, signal) => stopped(`Codex stopped unexpectedly (${signal ?? `exit code ${code}`}).`))

    try {
      await rpc.request(
        'initialize',
        {
          clientInfo: { name: 'hexarch', title: 'Hexarch', version: '0.1.0' },
          // Plan mode, live settings and background terminals are only offered to clients that ask for them.
          capabilities: { experimentalApi: true, requestAttestation: false },
        },
        START_TIMEOUT_MS,
      )
      rpc.notify('initialized')
      connection.methods = await discoverMethods(rpc)
    } catch (error) {
      child.kill('SIGTERM')
      stopped('Codex did not start properly.')
      throw error
    }
    return connection
  }

  private route(connection: Connection, message: Message): void {
    const threadId = threadOf(message.params)
    if (!threadId) {
      const thread = (message.params as { thread?: Thread }).thread
      if (message.method === 'thread/started' && thread?.parentThreadId) this.adopt(connection, thread)
      else if (message.id !== undefined) this.reject(connection, message.id, message.method)
      else this.broadcast(connection, message)
      return
    }
    const handler = connection.handlers.get(threadId)
    if (handler) return this.deliver(connection, handler, threadId, message)
    if (connection.retired.has(threadId)) {
      if (message.id !== undefined) this.reject(connection, message.id, message.method)
      return
    }
    const waiting = connection.orphans.get(threadId)
    if (waiting) waiting.push(message)
    else {
      connection.orphans.set(threadId, [message])
      void this.findOwner(connection, threadId)
    }
  }

  private deliver(connection: Connection, handler: ThreadHandler, threadId: string, message: Message): void {
    try {
      if (message.id === undefined) handler.onNotification(message.method, message.params, threadId)
      else handler.onRequest(message.id, message.method, message.params, threadId)
    } catch (error) {
      this.deps.log(`codex: could not handle ${message.method}: ${String(error)}`)
      if (message.id !== undefined) connection.rpc.respondError(message.id, 'The client failed to handle this request.')
    }
  }

  private broadcast(connection: Connection, { method, params }: Message): void {
    if (method === 'configWarning' || method === 'deprecationNotice') this.deps.log(`codex: ${JSON.stringify(params)}`)
    for (const listener of this.listeners) listener(method, params)
    for (const handler of new Set(connection.handlers.values())) handler.onNotification(method, params, undefined)
  }

  /** Subagent threads are not announced; the first message about one may be all there is. */
  private async findOwner(connection: Connection, threadId: string): Promise<void> {
    let thread: Thread | undefined
    try {
      thread = (await connection.rpc.request<{ thread: Thread }>('thread/read', { threadId, includeTurns: false })).thread
    } catch {
      // Not readable yet. A session that is being opened, or that started it, can still claim it.
    }
    if (!connection.orphans.has(threadId)) return
    if (thread?.parentThreadId && this.adopt(connection, thread)) return
    await new Promise((resolve) => setTimeout(resolve, CLAIM_MS))
    if (!connection.orphans.has(threadId)) return
    const messages = connection.orphans.get(threadId) ?? []
    connection.orphans.delete(threadId)
    connection.retired.add(threadId)
    for (const message of messages) if (message.id !== undefined) this.reject(connection, message.id, message.method)
  }

  private adopt(connection: Connection, thread: Thread): boolean {
    const handler = thread.parentThreadId ? connection.handlers.get(thread.parentThreadId) : undefined
    if (!handler) return false
    handler.onAdopted(thread)
    if (!connection.handlers.has(thread.id)) this.attach(thread.id, handler)
    return true
  }

  private reject(connection: Connection, id: RequestId, method: string): void {
    this.deps.log(`codex: declined unsupported request ${method}`)
    connection.rpc.respondError(id, `Hexarch does not support ${method}.`)
  }
}

function threadOf(params: unknown): string | undefined {
  const id = (params as { threadId?: unknown }).threadId
  return typeof id === 'string' ? id : undefined
}

/** The server names every method it knows when it is asked for one that does not exist. */
async function discoverMethods(rpc: Rpc): Promise<Set<string> | undefined> {
  try {
    await rpc.request('hexarch/methods', {})
  } catch (error) {
    if (!(error instanceof RpcError)) throw error
    const expected = error.message.split('expected one of')[1]
    if (expected) return new Set([...expected.matchAll(/`([^`]+)`/g)].map((match) => match[1] as string))
  }
  return undefined
}

function lastLine(stderr: string): string {
  return stderr.trim().split('\n').at(-1)?.trim().slice(0, 400) ?? ''
}
