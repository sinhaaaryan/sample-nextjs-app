import type { RequestId } from './protocol'

/** An error the server answered with, as opposed to a dead process or a timeout. */
export class RpcError extends Error {
  readonly code: number

  constructor(code: number, message: string) {
    super(message)
    this.name = 'RpcError'
    this.code = code
  }
}

export interface RpcHandlers {
  send(line: string): void
  notification(method: string, params: unknown): void
  request(id: RequestId, method: string, params: unknown): void
  /** Something arrived that is not a JSON-RPC message. */
  garbage(line: string): void
}

interface Waiting {
  method: string
  resolve(value: unknown): void
  reject(error: Error): void
  timer: NodeJS.Timeout
}

export const METHOD_NOT_FOUND = -32601
const INTERNAL_ERROR = -32603
const DEFAULT_TIMEOUT_MS = 30_000

/** JSON-RPC over newline-delimited JSON, in both directions. Knows nothing about processes. */
export class Rpc {
  private readonly waiting = new Map<number, Waiting>()
  private readonly handlers: RpcHandlers
  private nextId = 1
  private rest = ''
  private failure: Error | undefined

  constructor(handlers: RpcHandlers) {
    this.handlers = handlers
  }

  request<T>(method: string, params?: unknown, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<T> {
    if (this.failure) return Promise.reject(this.failure)
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id)
        reject(new Error(`Codex did not answer ${method} within ${Math.round(timeoutMs / 1000)} seconds.`))
      }, timeoutMs)
      this.waiting.set(id, { method, resolve: resolve as (value: unknown) => void, reject, timer })
      this.write({ id, method, params })
    })
  }

  notify(method: string, params?: unknown): void {
    this.write({ method, params })
  }

  respond(id: RequestId, result: unknown): void {
    this.write({ id, result })
  }

  respondError(id: RequestId, message: string, code = METHOD_NOT_FOUND): void {
    this.write({ id, error: { code, message } })
  }

  /** Feeds output of the server; chunks may split lines anywhere. */
  receive(chunk: string): void {
    const lines = (this.rest + chunk).split('\n')
    this.rest = lines.pop() ?? ''
    for (const line of lines) if (line.trim()) this.line(line)
  }

  /** Rejects everything outstanding and every later request. */
  fail(error: Error): void {
    if (this.failure) return
    this.failure = error
    for (const { reject, timer } of this.waiting.values()) {
      clearTimeout(timer)
      reject(error)
    }
    this.waiting.clear()
  }

  private write(message: object): void {
    if (!this.failure) this.handlers.send(`${JSON.stringify(message)}\n`)
  }

  private line(line: string): void {
    let message: { id?: RequestId; method?: string; params?: unknown; result?: unknown; error?: { code?: number; message?: string } }
    try {
      message = JSON.parse(line)
    } catch {
      return this.handlers.garbage(line)
    }
    if (typeof message !== 'object' || message === null) return this.handlers.garbage(line)
    if (typeof message.method === 'string') {
      if (message.id === undefined) this.handlers.notification(message.method, message.params ?? {})
      else this.handlers.request(message.id, message.method, message.params ?? {})
      return
    }
    const waiting = this.waiting.get(message.id as number)
    if (!waiting) return
    this.waiting.delete(message.id as number)
    clearTimeout(waiting.timer)
    if (message.error) waiting.reject(new RpcError(message.error.code ?? INTERNAL_ERROR, message.error.message ?? `${waiting.method} failed.`))
    else waiting.resolve(message.result)
  }
}
