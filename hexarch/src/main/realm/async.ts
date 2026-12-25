export class TimeoutError extends Error {}

/** Raised inside the realm when an operation was overtaken by a newer one. Never shown to the user. */
export class SupersededError extends Error {}

export interface Deferred<T> {
  promise: Promise<T>
  resolve(value: T): void
  reject(error: Error): void
}

export function deferred<T = void>(): Deferred<T> {
  const { promise, resolve, reject } = Promise.withResolvers<T>()
  // Often nobody is waiting when these fail; that must not surface as an unhandled rejection.
  promise.catch(() => {})
  return { promise, resolve, reject }
}

/**
 * Runs something that may throw, reject or never settle, and always settles within `ms`.
 * A late rejection is swallowed.
 */
export async function guard<T>(run: () => Promise<T> | T, ms: number, timeoutMessage: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const work = (async () => run())()
  work.catch(() => {})
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new TimeoutError(timeoutMessage)), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

export function messageOf(error: unknown): string {
  const text = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  return text.trim() || 'Something went wrong without an explanation.'
}
