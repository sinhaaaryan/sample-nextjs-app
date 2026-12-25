import { copyFile, mkdir, open, readFile, rename, appendFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { City, Loop, Settings, TranscriptItem, TranscriptOp, TurnRecord, Unit } from '@shared/types'
import { messageOf } from './async'
import { Transcript } from './transcript'

/** Raise when the layout of anything under the data directory changes, and convert older versions in `load`. */
export const FORMAT = 1

/** A unit plus what the realm has to remember about it that nobody else needs to see. */
export interface StoredUnit {
  unit: Unit
  /** Queued orders the user already gave but no engine has taken; they go before any newer order. */
  undelivered: string[]
  /** Handoff brief that still has to reach the new engine. */
  brief?: { text: string; since?: string }
  acceptedTodos?: string
  /** A turn was running. */
  busy: boolean
}

export interface StoredRealm {
  format: number
  seed: number
  turn: TurnRecord
  totals: { tokens: number; costUsd: number; loopsClosed: number; ordersGiven: number }
  cities: City[]
  units: StoredUnit[]
  /** Open and snoozed. */
  loops: Loop[]
  /** Uncommitted changes the user has waved through: loop key -> fingerprint. */
  acceptedChanges: Record<string, string>
  settings: Settings
}

const SAVE_DELAY = 500
const URGENT_DELAY = 15
const RETRY_DELAY = 5000
const MAX_LEDGER_LOOPS = 2000

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null

/**
 * Files under the data directory:
 *   realm.json                 everything small, replaced as a whole
 *   transcripts/<unit>.jsonl   one TranscriptOp per line, compacted when read
 *   loops.jsonl, turns.jsonl   closed loops and past turns, append only
 */
export class Store {
  private readonly appends = new Map<string, { text: string; running?: Promise<void> }>()
  private pending: (() => StoredRealm) | undefined
  private timer: NodeJS.Timeout | undefined
  private due = Infinity
  private saving: Promise<void> = Promise.resolve()

  private constructor(
    private readonly dir: string,
    private readonly log: (message: string) => void,
  ) {}

  static async open(dir: string, log: (message: string) => void): Promise<Store> {
    await mkdir(join(dir, 'transcripts'), { recursive: true })
    return new Store(dir, log)
  }

  private path(name: string): string {
    return join(this.dir, name)
  }

  /* ------------------------------------------------------ realm.json */

  /** `problem` is set when there was a file but it could not be used; a copy has been kept. */
  async load(): Promise<{ state?: StoredRealm; problem?: string }> {
    const file = this.path('realm.json')
    let text: string
    try {
      text = await readFile(file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
      // Not being allowed to read it must not end in overwriting it.
      throw new Error(`Cannot read ${file}: ${messageOf(error)}`)
    }
    let why: string
    try {
      const state: unknown = JSON.parse(text)
      const usable =
        isRecord(state) && Array.isArray(state.cities) && Array.isArray(state.units) && Array.isArray(state.loops) && isRecord(state.turn)
      if (usable && state.format === FORMAT) return { state: state as unknown as StoredRealm }
      why = usable && typeof state.format === 'number' && state.format > FORMAT ? 'was written by a newer version of Hexarch' : 'is damaged'
    } catch {
      why = 'is damaged'
    }
    const backup = this.path(`realm.unreadable-${new Date().toISOString().replace(/[:.]/g, '-')}.json`)
    await copyFile(file, backup)
    return { problem: `The saved realm ${why}, so this is a new one. The old file is kept at ${backup}.` }
  }

  /** Saves soon. `urgent` is for what must survive a crash: loops, orders, turns. */
  save(state: () => StoredRealm, urgent: boolean): void {
    this.pending = state
    this.schedule(urgent ? URGENT_DELAY : SAVE_DELAY)
  }

  private schedule(delay: number): void {
    const due = Date.now() + delay
    if (this.timer && this.due <= due) return
    clearTimeout(this.timer)
    this.due = due
    this.timer = setTimeout(() => void this.writeState(), delay)
  }

  private writeState(): Promise<void> {
    clearTimeout(this.timer)
    this.timer = undefined
    this.saving = this.saving.then(async () => {
      const state = this.pending
      if (!state) return
      this.pending = undefined
      try {
        await this.replace('realm.json', JSON.stringify(state()))
      } catch (error) {
        this.log(`Saving the realm failed: ${messageOf(error)}`)
        this.pending ??= state
        this.schedule(RETRY_DELAY)
      }
    })
    return this.saving
  }

  /** Either the old or the new content is there afterwards, whatever happens in between. */
  private async replace(name: string, content: string): Promise<void> {
    const temporary = this.path(`${name}.tmp`)
    const file = await open(temporary, 'w')
    try {
      await file.writeFile(content)
      await file.sync()
    } finally {
      await file.close()
    }
    await rename(temporary, this.path(name))
  }

  /* --------------------------------------------------- line by line */

  private append(name: string, lines: readonly unknown[]): void {
    if (lines.length === 0) return
    const queue = this.appends.get(name) ?? { text: '' }
    this.appends.set(name, queue)
    queue.text += lines.map((line) => `${JSON.stringify(line)}\n`).join('')
    queue.running ??= this.drain(name, queue)
  }

  private async drain(name: string, queue: { text: string; running?: Promise<void> }): Promise<void> {
    // Leaves the caller's tick first, so that `running` is assigned and bursts are written together.
    await Promise.resolve()
    while (queue.text !== '') {
      const text = queue.text
      queue.text = ''
      try {
        await appendFile(this.path(name), text)
      } catch (error) {
        this.log(`Writing ${name} failed: ${messageOf(error)}`)
        // It may be half written; a line break keeps the damage to that one line. Retried with the next append.
        queue.text = `\n${text}${queue.text}`
        break
      }
    }
    queue.running = undefined
  }

  /** Skips lines that are damaged and makes sure the file can be appended to. */
  private async readLines(name: string): Promise<{ lines: unknown[]; damaged: boolean }> {
    let text: string
    try {
      text = await readFile(this.path(name), 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.log(`Reading ${name} failed: ${messageOf(error)}`)
      return { lines: [], damaged: false }
    }
    const lines: unknown[] = []
    let damaged = false
    for (const line of text.split('\n')) {
      if (line === '') continue
      try {
        lines.push(JSON.parse(line))
      } catch {
        damaged = true
      }
    }
    if (text !== '' && !text.endsWith('\n')) {
      damaged = true
      await appendFile(this.path(name), '\n').catch(() => {})
    }
    return { lines, damaged }
  }

  /* ----------------------------------------------------- transcripts */

  private transcriptFile(unitId: string): string {
    return `transcripts/${unitId.replace(/[^\w-]/g, '_')}.jsonl`
  }

  appendTranscript(unitId: string, ops: readonly TranscriptOp[]): void {
    this.append(this.transcriptFile(unitId), ops)
  }

  /** Call before the first append. */
  async readTranscript(unitId: string): Promise<TranscriptItem[]> {
    const name = this.transcriptFile(unitId)
    const { lines, damaged } = await this.readLines(name)
    const transcript = new Transcript()
    for (const line of lines) {
      try {
        transcript.apply(line as TranscriptOp)
      } catch {
        // Valid JSON, but not an op.
      }
    }
    const items = transcript.all()
    if (damaged || lines.length > items.length * 2 + 50) {
      const content = items.map((item) => `${JSON.stringify({ op: 'upsert', item } satisfies TranscriptOp)}\n`).join('')
      await this.replace(name, content).catch((error) => this.log(`Compacting ${name} failed: ${messageOf(error)}`))
    }
    return items
  }

  /* ---------------------------------------------------------- ledger */

  appendLoop(loop: Loop): void {
    this.append('loops.jsonl', [loop])
  }

  appendTurn(turn: TurnRecord): void {
    this.append('turns.jsonl', [turn])
  }

  async readLedger(): Promise<{ loops: Loop[]; turns: TurnRecord[] }> {
    const [loops, turns] = await Promise.all([this.readLines('loops.jsonl'), this.readLines('turns.jsonl')])
    return {
      loops: loops.lines.filter((l): l is Loop => isRecord(l) && typeof l.id === 'string').slice(-MAX_LEDGER_LOOPS),
      turns: turns.lines.filter((t): t is TurnRecord => isRecord(t) && typeof t.number === 'number'),
    }
  }

  async flush(): Promise<void> {
    await Promise.all([...this.appends.values()].map((queue) => queue.running))
    // Second chance for anything that failed.
    await Promise.all(
      [...this.appends].filter(([, queue]) => queue.text !== '').map(([name, queue]) => (queue.running ??= this.drain(name, queue))),
    )
    await this.writeState()
    clearTimeout(this.timer)
    this.timer = undefined
  }
}
