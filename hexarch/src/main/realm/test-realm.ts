import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { RealmCommand, RealmEvent } from '@shared/commands'
import type { Loop, TranscriptItem, TranscriptOp, Unit } from '@shared/types'
import { FakeEngine, type FakeSession } from './fake-engine'
import { Realm } from './realm'
import type { Timeouts } from './unit'

const cleanups: (() => Promise<void> | void)[] = []

/** Call from afterEach. */
export async function cleanUp(): Promise<void> {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
}

export function temporaryDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'hexarch-realm-')))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  return dir
}

export function write(dir: string, files: Record<string, string | Buffer>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), content)
  }
}

export const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8' })

export function temporaryRepo(files: Record<string, string | Buffer> = { 'readme.md': 'hello\n' }): string {
  // The developer's own configuration (signing, hooks) must not take part.
  Object.assign(process.env, {
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com',
  })
  const dir = temporaryDir()
  git(dir, 'init', '--quiet', '--initial-branch=main')
  write(dir, files)
  git(dir, 'add', '--all')
  git(dir, 'commit', '--quiet', '--allow-empty', '--message=start')
  return dir
}

export async function until<T>(check: () => T | undefined | false, what = 'the condition'): Promise<T> {
  const deadline = Date.now() + 5000
  for (;;) {
    let value: T | undefined | false
    try {
      value = check()
    } catch {
      // For example a session that does not exist yet.
    }
    if (value) return value
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

export const pause = (ms = 40): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

const FAST: Partial<Timeouts> = { firstProbe: 200, open: 400, send: 300, interrupt: 200, respond: 200, query: 300, close: 100, grace: 60 }

export class Bench {
  readonly events: RealmEvent[] = []
  readonly logs: string[] = []
  readonly claude = new FakeEngine('claude')
  readonly codex = new FakeEngine('codex')
  readonly dataDir: string
  realm!: Realm
  clock = 1_700_000_000_000
  cityId = ''

  constructor(readonly path = temporaryDir(), dataDir?: string) {
    this.dataDir = dataDir ?? temporaryDir()
  }

  static async start(path?: string): Promise<Bench> {
    const bench = new Bench(path)
    await bench.open()
    bench.cityId = (await bench.do({ type: 'city.found', path: bench.path })).cityId!
    return bench
  }

  async open(): Promise<void> {
    const realm = await Realm.open({
      engines: [this.claude, this.codex], dataDir: this.dataDir, now: () => this.clock++, log: (m) => this.logs.push(m), timeouts: FAST,
    })
    this.realm = realm
    realm.onEvent((event) => this.events.push(event))
    cleanups.push(() => realm.close())
  }

  /** A second realm on the files as they are now, as after a crash: the first one gets no say any more. */
  async crash(): Promise<Bench> {
    // Transcripts are written with the events, up to 66 ms after the fact.
    await pause(100)
    const copy = temporaryDir()
    rmSync(copy, { recursive: true })
    execFileSync('cp', ['-R', this.dataDir, copy])
    const next = new Bench(this.path, copy)
    next.clock = this.clock
    next.cityId = this.cityId
    await next.open()
    return next
  }

  async restart(): Promise<void> {
    await this.realm.close()
    await this.open()
  }

  async do(command: RealmCommand) {
    const result = await this.realm.execute(command)
    if (!result.ok) throw new Error(result.error)
    return result.data
  }

  async fails(command: unknown): Promise<string> {
    const result = await this.realm.execute(command)
    if (result.ok) throw new Error('Expected the command to fail')
    return result.error
  }

  async spawn(extra: Partial<Extract<RealmCommand, { type: 'unit.spawn' }>> = {}): Promise<string> {
    return (await this.do({ type: 'unit.spawn', cityId: this.cityId, name: 'Ada', ...extra })).unitId!
  }

  /** A unit in the middle of its first turn, and its session. */
  async working(order = 'Fix the login page', extra: Partial<Extract<RealmCommand, { type: 'unit.spawn' }>> = {}): Promise<{ id: string; session: FakeSession }> {
    const id = await this.spawn({ order, ...extra })
    const session = await until(() => [this.claude, this.codex].flatMap((e) => e.sessions).find((s) => s.options.unitId === id && s.running), 'a running session')
    return { id, session }
  }

  order(unitId: string, text: string, whenBusy: 'steer' | 'queue' = 'steer') {
    return this.do({ type: 'unit.order', unitId, text, via: 'text', whenBusy })
  }

  unit(id: string): Unit {
    const unit = this.realm.snapshot().units.find((other) => other.id === id)
    if (!unit) throw new Error('No such unit')
    return unit
  }

  loops(unitId?: string): Loop[] {
    return this.realm.snapshot().loops.filter((loop) => loop.kind !== 'changes' && (!unitId || loop.unitId === unitId))
  }

  kinds(unitId?: string): string[] {
    return this.loops(unitId).map((loop) => loop.kind)
  }

  async closedLoops(): Promise<Loop[]> {
    return (await this.realm.query('ledger', {})).loops.filter((loop) => loop.state === 'closed')
  }

  transcript(unitId: string): Promise<TranscriptItem[]> {
    return this.realm.query('transcript', { unitId })
  }

  opsFor(unitId: string): TranscriptOp[] {
    return this.events.flatMap((event) => (event.type === 'transcript' && event.unitId === unitId ? event.ops : []))
  }

  toasts(): string[] {
    return this.events.flatMap((event) => (event.type === 'toast' ? [event.text] : []))
  }
}
