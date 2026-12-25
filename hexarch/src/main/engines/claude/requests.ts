import type { EngineSink } from '@shared/engine'
import type { PendingRequest, RequestResponse } from '@shared/types'

interface Open {
  request: PendingRequest
  answer(response: RequestResponse): void
  cancel(): void
}

/** Requests waiting for the user. Each is announced once and resolved once, however it ends. */
export class RequestBoard {
  private readonly open = new Map<string, Open>()

  constructor(private readonly emit: EngineSink) {}

  /**
   * Resolves with the converted answer, or with `cancelled` when the engine withdraws the question or the
   * session ends. `convert` may throw for an answer that makes no sense; the request then stays open.
   */
  ask<T>(request: PendingRequest, signal: AbortSignal, convert: (response: RequestResponse) => T, cancelled: T): Promise<T> {
    if (signal.aborted) return Promise.resolve(cancelled)
    return new Promise((resolve) => {
      const settle = (value: T): void => {
        if (!this.open.delete(request.id)) return
        signal.removeEventListener('abort', cancel)
        this.emit({ type: 'request-resolved', requestId: request.id })
        resolve(value)
      }
      const cancel = (): void => settle(cancelled)
      this.open.set(request.id, { request, answer: (response) => settle(convert(response)), cancel })
      signal.addEventListener('abort', cancel)
      this.emit({ type: 'request', request })
    })
  }

  answer(requestId: string, response: RequestResponse): void {
    const open = this.open.get(requestId)
    if (!open) throw new Error('Claude is no longer waiting for this answer.')
    open.answer(response)
  }

  cancel(which: (request: PendingRequest) => boolean = () => true): void {
    for (const open of [...this.open.values()]) if (which(open.request)) open.cancel()
  }
}
