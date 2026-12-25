import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { dirname } from 'node:path'

const MAX_BYTES = 2_000_000

/** Appends to a file, keeping one older generation. Synchronous, so the last line before a crash is kept. */
export function createLog(file: string, echo: boolean): (message: string) => void {
  try {
    mkdirSync(dirname(file), { recursive: true })
    if (statSync(file).size > MAX_BYTES) renameSync(file, `${file}.1`)
  } catch {
    // No log yet.
  }
  return (message) => {
    const line = `${new Date().toISOString()} ${message}\n`
    if (echo) process.stderr.write(line)
    try {
      appendFileSync(file, line, { mode: 0o600 })
    } catch {
      // A full disk must not take the app down.
    }
  }
}

export function describeError(error: unknown): string {
  return error instanceof Error ? (error.stack ?? error.message) : String(error)
}
