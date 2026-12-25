import { randomInt, randomUUID } from 'node:crypto'
import { realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'
import type { CommandData, CommandResult, ParsedRealmCommand, RealmEvent, RealmQueries, RealmQuery } from '@shared/commands'
import { realmCommandSchema } from '@shared/commands'
import type { EngineAdapter } from '@shared/engine'
import { hexEquals } from '@shared/hex'
import type {
  City, EngineId, EngineStatus, Hex, Loop, OrderSource, PastSession, QueuedOrder, RealmSnapshot, Settings,
  TranscriptItem, TranscriptOp, TurnRecord, Unit,
} from '@shared/types'
import { excerpt } from '@shared/util'
import { guard, messageOf } from './async'
import { describeChanges, describeWait } from './describe'
import { FileIndex } from './files'
import { addWorktree, commitAll, countTracked, retireWorktree, review, survey } from './git'
import { LoopBook, loopKey, type Resolution } from './loops'
import { isNameTaken, pickName, slug } from './names'
import { placeCity, placeUnit } from './placement'
import { DEFAULT_SETTINGS, mergeSettings, restoreSettings } from './settings'
import { FORMAT, Store, type StoredRealm, type StoredUnit } from './store'
import { pushOp } from './transcript'
import { DEFAULT_TIMEOUTS, mergeConfig, UnitActor, type Timeouts, type UnitHost } from './unit'

export interface RealmDeps {
  engines: EngineAdapter[]
  dataDir: string
  demo?: boolean
  now?: () => number
  log(message: string): void
  /** Overrides for tests. */
  timeouts?: Partial<Timeouts>
}

type Command<T extends ParsedRealmCommand['type']> = Extract<ParsedRealmCommand, { type: T }>

/** About 15 events a second. */
const EMIT_INTERVAL = 66
const TICK_INTERVAL = 5_000
/** Ticks this late mean the computer was asleep. */
const SLEPT = 60_000
const CITY_COLORS = 12

interface SpawnPlan {
  city: City
  name?: string
  hex?: Hex
  engine: EngineId
  config?: Partial<Unit['config']>
  cwd?: string
  worktree?: Unit['worktree']
  newWorktree?: boolean
  resume?: string
}

export class Realm {
  private readonly adapters: Map<EngineId, EngineAdapter>
  private readonly timeouts: Timeouts
  private readonly now: () => number
  private readonly log: (message: string) => void
  private readonly demo: boolean

  private seed = randomInt(1, 2 ** 31)
  private turn: TurnRecord
  private totals = { tokens: 0, costUsd: 0, loopsClosed: 0, ordersGiven: 0 }
  private cities: City[] = []
  private readonly units = new Map<string, UnitActor>()
  private loops!: LoopBook
  private acceptedChanges: Record<string, string> = {}
  private engines: EngineStatus[]
  private current: Settings
  private pastTurns: TurnRecord[] = []
  private pastLoops: Loop[] = []

  private readonly listeners = new Set<(event: RealmEvent) => void>()
  /** Toasts from before anyone was listening. */
  private unheard: RealmEvent[] = []
  private emitTimer: NodeJS.Timeout | undefined
  private lastEmit = 0
  private snapshotDue = false
  private readonly outgoing = new Map<string, TranscriptOp[]>()

  private readonly files = new FileIndex()
  private readonly surveys = new Map<string, { again: boolean; done: Promise<void> }>()
  /** Commit each directory was on when its changes were first noticed. */
  private readonly heads = new Map<string, string | undefined>()
  /** Names and places promised to units that are still being set up. */
  private readonly reservedNames = new Set<string>()
  private readonly reservedHexes: Hex[] = []
  private ticker: NodeJS.Timeout | undefined
  private closing: Promise<void> | undefined

  private constructor(deps: RealmDeps, private readonly store: Store, private readonly dataDir: string) {
    this.adapters = new Map(deps.engines.map((engine) => [engine.id, engine]))
    this.timeouts = { ...DEFAULT_TIMEOUTS, ...deps.timeouts }
    this.now = deps.now ?? Date.now
    this.log = deps.log
    this.demo = deps.demo ?? false
    const defaultEngine = this.adapters.has(DEFAULT_SETTINGS.defaultEngine) ? DEFAULT_SETTINGS.defaultEngine : (deps.engines[0]?.id ?? DEFAULT_SETTINGS.defaultEngine)
    this.current = { ...DEFAULT_SETTINGS, defaultEngine }
    this.turn = this.newTurn(1)
    this.engines = deps.engines.map(({ id, name }) => ({ id, name, installed: false, signedIn: 'unknown', problem: 'Still being looked for.' }))
  }

  static async open(deps: RealmDeps): Promise<Realm> {
    const dataDir = resolve(deps.dataDir)
    const store = await Store.open(dataDir, deps.log)
    const realm = new Realm(deps, store, dataDir)
    await realm.load()
    await Promise.race([realm.probe(), new Promise((done) => setTimeout(done, realm.timeouts.firstProbe))])
    realm.startTicking()
    return realm
  }

  /* --------------------------------------------------------- outside */

  get settings(): Settings {
    return this.current
  }

  snapshot(): RealmSnapshot {
    return structuredClone({
      seed: this.seed,
      turn: this.turn,
      cities: this.cities,
      units: [...this.units.values()].map((actor) => actor.unit),
      loops: this.loops.list(),
      engines: this.engines,
      settings: this.current,
      totals: this.totals,
      demo: this.demo,
    })
  }

  async execute(command: unknown): Promise<CommandResult> {
    try {
      if (this.closing) throw new Error('Hexarch is closing.')
      const parsed = realmCommandSchema.safeParse(command)
      if (!parsed.success) {
        const issue = parsed.error.issues[0]
        throw new Error(`That is not a valid command: ${[issue?.path.join('.'), issue?.message].filter(Boolean).join(': ')}`)
      }
      return { ok: true, data: await this.run(parsed.data) }
    } catch (error) {
      return { ok: false, error: messageOf(error) }
    }
  }

  async query<Q extends RealmQuery>(name: Q, args: RealmQueries[Q]['args']): Promise<RealmQueries[Q]['result']> {
    const handlers: { [K in RealmQuery]: (args: RealmQueries[K]['args']) => Promise<RealmQueries[K]['result']> } = {
      transcript: ({ unitId }) => this.actor(unitId).items(() => this.sendTranscripts(unitId)),
      features: (of) => this.featuresOf(of),
      diff: async ({ cityId, unitId }) => review(this.dirFor(cityId, unitId)),
      pastSessions: ({ cityId }) => this.pastSessions(this.city(cityId)),
      files: ({ cityId, unitId, query }) => this.files.query(this.dirFor(cityId, unitId), query),
      ledger: async () => structuredClone({
        turns: [...this.pastTurns, this.turn],
        loops: [...this.pastLoops, ...this.loops.list()].sort((a, b) => a.openedAt - b.openedAt),
      }),
    }
    const handler = handlers[name]
    if (!handler) throw new Error(`There is no query called ${String(name)}.`)
    return handler(args)
  }

  onEvent(listener: (event: RealmEvent) => void): () => void {
    this.listeners.add(listener)
    const missed = this.unheard
    this.unheard = []
    if (missed.length > 0) queueMicrotask(() => missed.forEach((event) => this.emit(event)))
    return () => this.listeners.delete(listener)
  }

  /** For the terminal: the engine's own interface on a unit's session. */
  async terminalCommand(unitId: string): Promise<{ file: string; args: string[]; env: Record<string, string>; cwd: string }> {
    return this.actor(unitId).terminalCommand()
  }

  /** To be called once the process started from `terminalCommand` is gone, or could not be started. */
  terminalClosed(unitId: string): void {
    if (!this.closing) this.units.get(unitId)?.terminalClosed()
  }

  close(): Promise<void> {
    this.closing ??= (async () => {
      clearInterval(this.ticker)
      this.sendAll()
      clearTimeout(this.emitTimer)
      // Written as things stand now, so that the next start knows who was in the middle of something.
      const state = this.state()
      this.store.save(() => state, true)
      await this.store.flush()
      await Promise.all([...this.units.values()].map((actor) => actor.dispose()))
      // Closing may have given a session a new id, which `state` shares with its unit.
      this.store.save(() => state, true)
      await this.store.flush()
      await Promise.all(
        [...this.adapters.values()].map((adapter) =>
          guard(() => adapter.dispose(), this.timeouts.close, 'timed out').catch((error) => this.log(`Closing ${adapter.name}: ${messageOf(error)}`)),
        ),
      )
      await this.store.flush()
      this.listeners.clear()
    })()
    return this.closing
  }

  /** Checks everything that depends on the clock. Runs by itself every few seconds. */
  tick(): void {
    if (this.closing) return
    if (this.loops.wakeDue().length > 0) this.changed(true)
    for (const actor of this.units.values()) actor.checkPulse()
  }

  /* -------------------------------------------------------- commands */

  private async run(command: ParsedRealmCommand): Promise<CommandData> {
    switch (command.type) {
      case 'city.found': return this.foundCity(command)
      case 'city.rename': {
        const city = this.city(command.cityId)
        city.name = command.name.trim() || city.name
        this.changed(true)
        return { cityId: city.id }
      }
      case 'city.remove': return this.removeCity(this.city(command.cityId))
      case 'city.refresh': {
        const city = this.city(command.cityId)
        await Promise.all([...this.dirsOf(city)].map((dir) => this.survey(dir)))
        return { cityId: city.id }
      }
      case 'city.commit': {
        const dir = this.dirFor(command.cityId, command.unitId)
        await this.requireSeen(dir, command.state)
        await commitAll(dir, command.message)
        this.closeLoop(loopKey.changes(dir), { how: 'committed', by: 'you', note: excerpt(command.message) })
        await this.survey(dir)
        return { cityId: command.cityId }
      }
      case 'backlog.add': {
        const city = this.city(command.cityId)
        city.backlog.push({ id: randomUUID(), text: command.text, ...(command.images?.length ? { images: command.images } : {}), createdAt: this.now() })
        this.changed(true)
        return { cityId: city.id }
      }
      case 'backlog.remove':
        this.takeFromBacklog(this.city(command.cityId), command.orderId)
        return { cityId: command.cityId }
      case 'backlog.assign': {
        const city = this.city(command.cityId)
        const actor = this.actor(command.unitId)
        if (actor.unit.cityId !== city.id) throw new Error(`${actor.unit.name} belongs to another city.`)
        await actor.ready()
        const order = this.takeFromBacklog(city, command.orderId)
        actor.order(order.text, order.images, 'backlog', 'queue')
        return { unitId: actor.id }
      }

      case 'unit.spawn': return this.spawn(command)
      case 'unit.order': return this.forUnit(command.unitId, (actor) => actor.order(command.text, command.images, command.via, command.whenBusy))
      case 'unit.unqueue': return this.forUnit(command.unitId, (actor) => actor.unqueue(command.orderId))
      case 'unit.interrupt': return this.forUnit(command.unitId, (actor) => actor.interrupt())
      case 'unit.respond': return this.forUnit(command.unitId, (actor) => actor.respond(command.requestId, command.response))
      case 'unit.configure': return this.forUnit(command.unitId, (actor) => actor.configure(command.patch))
      case 'unit.act': return this.act(command)
      case 'unit.swap': {
        const actor = this.actor(command.unitId)
        await this.requireEngine(command.engine)
        await actor.ready()
        await actor.swap(command.engine, command.config, command.carryOn)
        return { unitId: actor.id }
      }
      case 'unit.rename': return this.rename(this.actor(command.unitId), command.name.trim())
      case 'unit.move': {
        const { unit } = this.actor(command.unitId)
        if (!hexEquals(unit.hex, command.hex) && this.occupied().some((hex) => hexEquals(hex, command.hex))) throw new Error('That place is taken.')
        unit.hex = { ...command.hex }
        this.changed()
        return { unitId: unit.id }
      }
      case 'unit.disband': return this.disband(this.actor(command.unitId))

      case 'loop.snooze': {
        const loop = this.loop(command.loopId)
        const { snooze } = command
        if ('until' in snooze ? snooze.until <= this.now() : snooze.untilTurn <= this.turn.number) throw new Error('That moment has already passed.')
        this.loops.snooze(loop.id, snooze)
        this.changed(true)
        return {}
      }
      case 'loop.wake':
        this.loops.wake(this.loop(command.loopId).id)
        this.changed(true)
        return {}
      case 'loop.close': return this.closeByHand(this.loop(command.loopId), command.note)

      case 'turn.end': return this.endTurn(command.force)

      case 'settings.update': {
        const before = this.current
        const next = mergeSettings(before, command.patch)
        if (!this.adapters.has(next.defaultEngine)) throw new Error('That engine is not available here.')
        this.current = next
        this.changed(true)
        if (before.claudePath !== next.claudePath || before.codexPath !== next.codexPath) void this.probe()
        return {}
      }
      case 'engines.probe':
        await this.probe()
        return {}
    }
  }

  private async forUnit(unitId: string, run: (actor: UnitActor) => void | Promise<void>): Promise<CommandData> {
    const actor = this.actor(unitId)
    await actor.ready()
    // It may have been disbanded while its transcript was loading.
    await run(this.actor(unitId))
    return { unitId }
  }

  private city(id: string): City {
    const city = this.cities.find((other) => other.id === id)
    if (!city) throw new Error('That city is no longer on the map.')
    return city
  }

  private actor(id: string): UnitActor {
    const actor = this.units.get(id)
    if (!actor) throw new Error('That unit no longer exists.')
    return actor
  }

  private loop(id: string): Loop {
    const loop = this.loops.get(id)
    if (!loop) throw new Error('That has already been dealt with.')
    return loop
  }

  /* ---------------------------------------------------------- cities */

  private async foundCity({ path, name, hex }: Command<'city.found'>): Promise<CommandData> {
    const wanted = resolve(path === '~' || path.startsWith('~/') ? join(homedir(), path.slice(1)) : path)
    const dir = await realpath(wanted).catch(() => undefined)
    if (!dir || !(await isDirectory(dir))) throw new Error(`There is no directory at ${wanted}.`)
    const known = this.cities.find((city) => city.path === dir)
    if (known) return { cityId: known.id }

    const colors = new Set(this.cities.map((city) => city.color % CITY_COLORS))
    const free = Array.from({ length: CITY_COLORS }, (_, i) => i).find((color) => !colors.has(color))
    const city: City = {
      id: randomUUID(),
      name: name?.trim() || basename(dir) || dir,
      path: dir,
      hex: placeCity(this.cities.map((other) => other.hex), this.occupied(), hex),
      color: free ?? this.cities.length,
      backlog: [],
      foundedAt: this.now(),
    }
    this.cities.push(city)
    this.changed(true)
    await this.survey(dir)
    return { cityId: city.id }
  }

  private async removeCity(city: City): Promise<CommandData> {
    const actors = this.unitsOf(city)
    const kept = [...new Set(actors.flatMap(({ unit }) => (unit.worktree ? [unit.worktree.path] : [])))]
    this.cities = this.cities.filter((other) => other !== city)
    for (const actor of actors) this.units.delete(actor.id)
    this.loops.close((loop) => loop.cityId === city.id, { how: 'dismissed', by: 'you', note: 'City removed' })
    this.changed(true)
    await Promise.all(actors.map((actor) => actor.dispose()))
    this.changed(true)
    if (kept.length > 0) this.toast('info', `Worktrees are left where they are: ${kept.join(', ')}`)
    return {}
  }

  private unitsOf(city: City): UnitActor[] {
    return [...this.units.values()].filter(({ unit }) => unit.cityId === city.id)
  }

  private takeFromBacklog(city: City, orderId: string): QueuedOrder {
    const at = city.backlog.findIndex((order) => order.id === orderId)
    if (at < 0) throw new Error('That order is no longer in the backlog.')
    const [order] = city.backlog.splice(at, 1)
    this.changed(true)
    return order!
  }

  private occupied(): Hex[] {
    return [...this.cities.map((city) => city.hex), ...[...this.units.values()].map(({ unit }) => unit.hex), ...this.reservedHexes]
  }

  /* ------------------------------------------------------------- git */

  /** The directory whose uncommitted changes a unit is answerable for. */
  private dirOf(unit: Unit): string {
    if (unit.worktree) return unit.cwd
    const city = this.cities.find((other) => other.id === unit.cityId)
    if (!city) return unit.cwd
    return contains(city.path, unit.cwd) ? city.path : unit.cwd
  }

  private dirFor(cityId: string, unitId?: string): string {
    const city = this.city(cityId)
    if (unitId === undefined) return city.path
    const { unit } = this.actor(unitId)
    if (unit.cityId !== city.id) throw new Error(`${unit.name} belongs to another city.`)
    return this.dirOf(unit)
  }

  private dirsOf(city: City): Set<string> {
    return new Set([city.path, ...this.unitsOf(city).map(({ unit }) => this.dirOf(unit))])
  }

  /** Keeps a commit from taking in work the user has not seen. */
  private async requireSeen(dir: string, state: string | undefined): Promise<void> {
    if (state === undefined) {
      const worker = [...this.units.values()].find((actor) => (actor.busy || actor.helper) && contains(dir, actor.unit.cwd))
      if (worker) throw new Error(`${worker.unit.name} is still working there. Look at the changes first, or wait until it is done.`)
      return
    }
    const found = await survey(dir)
    if (found && found.fingerprint !== state) throw new Error('The changes have moved on since you looked. Check them again.')
  }

  /**
   * Refreshes what is known about a directory. Requests made while one is under way share a single rerun.
   * `after` is the unit whose turn just ended there; only that can open a 'changes' loop, since changes that
   * were there all along are not something an agent left behind.
   */
  private survey(dir: string, after?: Unit): Promise<void> {
    if (after) this.leftBy.set(dir, after)
    const running = this.surveys.get(dir)
    if (running) {
      running.again = true
      return running.done
    }
    const job = { again: true, done: Promise.resolve() }
    this.surveys.set(dir, job)
    job.done = (async () => {
      try {
        while (job.again && !this.closing) {
          job.again = false
          await this.surveyOnce(dir)
        }
      } catch (error) {
        this.log(`git in ${dir}: ${messageOf(error)}`)
      } finally {
        this.surveys.delete(dir)
      }
    })()
    return job.done
  }

  /** Units that ended a turn since the directory was last surveyed at rest. */
  private readonly leftBy = new Map<string, Unit>()

  private async surveyOnce(dir: string): Promise<void> {
    const city = this.cities.find((other) => other.path === dir)
    const exists = await isDirectory(dir)
    const [found, tracked] = exists ? await Promise.all([survey(dir), city ? countTracked(dir) : undefined]) : []
    if (this.closing) return
    if (city) {
      if (exists) delete city.missing
      else city.missing = true
      city.git = found?.git
      city.trackedFiles = tracked
    }

    const key = loopKey.changes(dir)
    if (!found || found.files.length === 0) {
      this.leftBy.delete(dir)
      delete this.acceptedChanges[key]
      const committed = found?.head !== undefined && this.heads.has(dir) && this.heads.get(dir) !== found.head
      this.heads.delete(dir)
      this.closeLoop(key, { how: committed ? 'committed' : 'resolved', by: 'agent' })
      return this.changed()
    }

    const here = [...this.units.values()].filter(({ unit }) => this.dirOf(unit) === dir)
    const known = this.loops.byKey(key)
    const author = this.leftBy.get(dir)
    if (!here.some((actor) => actor.busy) && (known || author)) {
      this.leftBy.delete(dir)
      const owner = here.find(({ unit }) => unit.worktree)?.unit
      const home = city ?? this.cities.find((other) => other.id === (owner ?? author ?? here[0]?.unit)?.cityId)
      if (home && this.acceptedChanges[key] !== found.fingerprint) {
        if (!this.heads.has(dir)) this.heads.set(dir, found.head)
        const wording = describeChanges({ city: home.name, unit: owner?.name }, found.git, found.files)
        this.loops.open({ key, kind: 'changes', cityId: home.id, ...(owner ? { unitId: owner.id } : {}), ...wording })
        this.fingerprints.set(key, found.fingerprint)
        return this.changed(true)
      }
    }
    this.changed()
  }

  /** What each open 'changes' loop is about, to know the same changes again after the user dismissed them. */
  private readonly fingerprints = new Map<string, string>()

  private turnOver(actor: UnitActor): void {
    const dir = this.dirOf(actor.unit)
    this.files.invalidate(dir)
    void this.survey(dir, actor.unit)
  }

  /* ----------------------------------------------------------- units */

  private async spawn(command: Command<'unit.spawn'>): Promise<CommandData> {
    const city = this.city(command.cityId)
    const engine = command.engine ?? this.current.defaultEngine
    await this.requireEngine(engine)
    if (command.worktree && command.resumeSessionId) throw new Error('An existing session stays in the directory it was started in, so it cannot get its own worktree.')

    const actor = await this.create({
      city, engine, name: command.name, hex: command.hex, config: command.config, newWorktree: command.worktree, resume: command.resumeSessionId,
    })
    if (command.order?.trim() || command.images?.length) actor.order(command.order ?? '', command.images, command.via ?? 'text', 'steer')
    return { unitId: actor.id }
  }

  private async create(plan: SpawnPlan): Promise<UnitActor> {
    const { city, engine, resume } = plan
    if (resume) this.requireFreeSession(engine, resume)
    const name = this.freeName(plan.name)
    const hex = placeUnit(this.occupied(), plan.hex ?? city.hex)
    this.reservedNames.add(name)
    this.reservedHexes.push(hex)
    try {
      const id = randomUUID()
      let { worktree, cwd = city.path } = plan
      let history: TranscriptItem[] | undefined
      if (plan.newWorktree) {
        const tag = `${slug(name)}-${id.slice(0, 6)}`
        const made = await addWorktree(city.path, join(this.dataDir, 'worktrees', tag), `hexarch/${tag}`)
        worktree = made.worktree
        cwd = made.cwd
      }
      if (resume) {
        const adapter = this.adapter(engine)
        if (!plan.cwd) cwd = (await this.sessionDir(city, engine, resume)) ?? cwd
        history = await guard(() => adapter.readSession(resume, cwd), this.timeouts.query, `${adapter.name} did not hand over the session.`)
        this.requireFreeSession(engine, resume)
      }
      if (!this.cities.includes(city)) throw new Error('That city is no longer on the map.')

      const now = this.now()
      const unit: Unit = {
        id, name, engine, cityId: city.id, hex, cwd,
        status: 'dormant', activity: '', objective: '',
        config: mergeConfig({ stance: this.current.defaultStance }, plan.config ?? {}),
        tenures: [{ engine, startedAt: now, ...(resume ? { sessionId: resume } : {}) }],
        ...(worktree ? { worktree } : {}),
        usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0 },
        todos: [], escorts: [], queue: [], requests: [],
        createdAt: now, lastActivityAt: now,
      }
      const actor = this.enlist({ unit, undelivered: [], busy: false })
      await actor.ready()
      if (history) actor.adopt(history)
      this.changed(true)
      return actor
    } finally {
      this.reservedNames.delete(name)
      this.reservedHexes.splice(this.reservedHexes.indexOf(hex), 1)
    }
  }

  private enlist(stored: StoredUnit): UnitActor {
    const actor = new UnitActor(stored, this.host, () => this.store.readTranscript(stored.unit.id))
    this.units.set(actor.id, actor)
    return actor
  }

  private freeName(wish?: string): string {
    const taken = [...[...this.units.values()].map(({ unit }) => unit.name), ...this.reservedNames]
    const name = wish?.trim().replace(/\s+/g, ' ')
    if (!name) return pickName(taken)
    if (isNameTaken(name, taken)) throw new Error(`There already is a unit called ${name}.`)
    return name
  }

  private async rename(actor: UnitActor, wish: string): Promise<CommandData> {
    const { unit } = actor
    const old = unit.name
    if (wish === '') throw new Error('A unit needs a name.')
    if (wish.toLowerCase() !== old.toLowerCase()) this.freeName(wish)
    unit.name = wish
    for (const loop of this.loops.ofUnit(unit.id)) {
      if (loop.title.startsWith(old)) this.loops.reword(loop.id, wish + loop.title.slice(old.length), loop.detail)
    }
    this.changed(true)
    return { unitId: unit.id }
  }

  /** Where a session was started, if that is somewhere else than in the city itself. */
  private async sessionDir(city: City, engine: EngineId, sessionId: string): Promise<string | undefined> {
    const adapter = this.adapter(engine)
    const sessions = await guard(() => adapter.listSessions(city.path), this.timeouts.query, 'timed out').catch((): PastSession[] => [])
    const dir = sessions.find((session) => session.sessionId === sessionId)?.cwd
    return dir && (await isDirectory(dir)) ? dir : undefined
  }

  private holderOf(engine: EngineId, sessionId: string): Unit | undefined {
    for (const { unit } of this.units.values()) {
      if (unit.tenures.some((tenure) => tenure.engine === engine && tenure.sessionId === sessionId)) return unit
    }
    return undefined
  }

  private requireFreeSession(engine: EngineId, sessionId: string): void {
    const holder = this.holderOf(engine, sessionId)
    if (holder) throw new Error(`${holder.name} already holds that session.`)
  }

  private async act({ unitId, actionId, args }: Command<'unit.act'>): Promise<CommandData> {
    const actor = this.actor(unitId)
    await actor.ready()
    const { message, markdown, forkedSessionId } = await actor.act(actionId, args)
    const data: CommandData = { unitId, action: { ...(message ? { message } : {}), ...(markdown ? { markdown } : {}) } }
    if (!forkedSessionId) return data
    const { unit } = actor
    const fork = await this.create({
      city: this.city(unit.cityId), engine: unit.engine, hex: unit.hex, config: unit.config, cwd: unit.cwd, worktree: unit.worktree, resume: forkedSessionId,
    })
    return { ...data, unitId: fork.id }
  }

  private async disband(actor: UnitActor): Promise<CommandData> {
    const { unit } = actor
    this.units.delete(unit.id)
    this.loops.close((loop) => loop.unitId === unit.id, { how: 'dismissed', by: 'you', note: 'Unit disbanded' })
    this.changed(true)
    await actor.dispose()

    const { worktree } = unit
    const city = this.cities.find((other) => other.id === unit.cityId)
    const shared = worktree && [...this.units.values()].find((other) => other.unit.worktree?.path === worktree.path)
    if (worktree && city && !shared) {
      const fate = await retireWorktree(city.path, worktree)
      if (!fate.removed) this.toast('info', `The worktree of ${unit.name} is kept because ${fate.why}: ${worktree.path}`)
    }
    if (city) void this.survey(city.path)
    this.changed(true)
    return {}
  }

  /* ----------------------------------------------- loops and turns */

  private closeLoop(key: string, resolution: Resolution): void {
    this.fingerprints.delete(key)
    if (this.loops.closeKey(key, resolution)) this.changed(true)
  }

  private closeByHand(loop: Loop, note?: string): CommandData {
    if (loop.requestId) {
      this.actor(loop.unitId ?? '').dismiss(loop.requestId, note)
      return {}
    }
    if (loop.kind === 'changes') {
      const fingerprint = this.fingerprints.get(loop.key)
      if (fingerprint) this.acceptedChanges[loop.key] = fingerprint
    }
    this.closeLoop(loop.key, { how: loop.kind === 'changes' ? 'dismissed' : 'acknowledged', by: 'you', ...(note ? { note } : {}) })
    if (loop.unitId) this.units.get(loop.unitId)?.acknowledged(loop.kind)
    return {}
  }

  private newTurn(number: number): TurnRecord {
    return { number, startedAt: this.now(), loopsOpened: 0, loopsClosed: 0, ordersGiven: 0, tokens: 0, costUsd: 0, carriedOver: 0 }
  }

  private endTurn(force: boolean): CommandData {
    const open = this.loops.blockers()
    if (open.length > 0 && !force) {
      throw new Error(open.length === 1 ? `1 loop still needs you: ${open[0]!.title}` : `${open.length} loops still need you, first: ${open[0]!.title}`)
    }
    const ended: TurnRecord = { ...this.turn, endedAt: this.now(), carriedOver: open.length }
    this.pastTurns.push(ended)
    this.store.appendTurn(ended)
    this.turn = this.newTurn(ended.number + 1)
    this.loops.wakeDue()
    for (const city of this.cities) this.dispatchBacklog(city)
    this.changed(true)
    return {}
  }

  /** Backlog orders go to units with nothing open, the longest idle first. Held-back queues come before that. */
  private dispatchBacklog(city: City): void {
    const free = this.unitsOf(city)
      // A sleeping question is still a question: work on something else would settle it unanswered.
      .filter((actor) => actor.canTakeWork && !this.loops.ofUnit(actor.id).some((loop) => loop.weight !== 'housekeeping'))
      .sort((a, b) => a.unit.lastActivityAt - b.unit.lastActivityAt)
    for (const actor of free) {
      if (actor.unit.queue.length > 0) this.give(actor, () => actor.releaseQueue())
      else {
        const order = city.backlog.shift()
        if (!order) continue
        this.give(actor, () => actor.order(order.text, order.images, 'backlog', 'queue'))
      }
    }
  }

  private give(actor: UnitActor, order: () => void): void {
    actor.ready().then(order).catch((error) => this.toast('error', `${actor.unit.name} did not get its order: ${messageOf(error)}`, actor.id))
  }

  /* --------------------------------------------------------- engines */

  private adapter(id: EngineId): EngineAdapter {
    const adapter = this.adapters.get(id)
    if (!adapter) throw new Error(`The engine ${id} is not available here.`)
    return adapter
  }

  private async probe(only?: EngineId): Promise<void> {
    await Promise.all(
      [...this.adapters.values()].filter(({ id }) => !only || id === only).map(async (adapter) => {
        const { id, name } = adapter
        const status = await guard(() => adapter.probe(), this.timeouts.probe, `${name} did not answer.`).catch(
          (error): EngineStatus => ({ id, name, installed: false, signedIn: 'unknown', problem: messageOf(error) }),
        )
        this.engines = this.engines.map((engine) => (engine.id === id ? { ...status, id } : engine))
        this.changed()
      }),
    )
  }

  /** Looks again before refusing, since the user may have installed it just now. */
  private async requireEngine(id: EngineId): Promise<void> {
    const { name } = this.adapter(id)
    const status = (): EngineStatus | undefined => this.engines.find((engine) => engine.id === id)
    if (!status()?.installed) await this.probe(id)
    const now = status()
    if (now?.installed) return
    throw new Error([`${name} cannot be used: ${now?.problem ?? 'it is not installed.'}`, now?.fix && `Try: ${now.fix}`].filter(Boolean).join(' '))
  }

  private async featuresOf(of: RealmQueries['features']['args']) {
    if ('unitId' in of) return this.actor(of.unitId).features()
    const adapter = this.adapter(of.engine)
    const { path } = this.city(of.cityId)
    return guard(() => adapter.features(path), this.timeouts.query, `${adapter.name} did not answer.`)
  }

  private async pastSessions(city: City): Promise<PastSession[]> {
    const lists = await Promise.all(
      [...this.adapters.values()].map((adapter) =>
        guard(() => adapter.listSessions(city.path), this.timeouts.query, 'timed out').catch((error): PastSession[] => {
          this.log(`Sessions of ${adapter.name}: ${messageOf(error)}`)
          return []
        }),
      ),
    )
    return lists
      .flat()
      .map(({ unitId: _, ...session }) => {
        const holder = this.holderOf(session.engine, session.sessionId)
        return holder ? { ...session, unitId: holder.id } : session
      })
      .sort((a, b) => b.updatedAt - a.updatedAt)
  }

  /* ---------------------------------------------------------- events */

  private readonly host: UnitHost = ((realm: Realm): UnitHost => ({
    get loops() { return realm.loops },
    get timeouts() { return realm.timeouts },
    now: () => realm.now(),
    settings: () => realm.current,
    adapter: (id) => realm.adapter(id),
    engineName: (id) => realm.adapters.get(id)?.name ?? id,
    changed: (urgent) => realm.changed(urgent),
    touched: () => realm.announce(),
    transcript: (unitId, op) => realm.addOp(unitId, op),
    toast: (level, text, unitId) => realm.toast(level, text, unitId),
    featuresChanged: (unitId) => realm.emit({ type: 'features-changed', unitId }),
    orderGiven: () => {
      realm.turn.ordersGiven++
      realm.totals.ordersGiven++
    },
    used: (delta) => {
      const tokens = delta.inputTokens + delta.outputTokens
      realm.turn.tokens += tokens
      realm.totals.tokens += tokens
      realm.turn.costUsd += delta.costUsd ?? 0
      realm.totals.costUsd += delta.costUsd ?? 0
    },
    turnOver: (actor) => realm.turnOver(actor),
    log: (message) => realm.log(message),
  }))(this)

  private emit(event: RealmEvent): void {
    if (this.listeners.size === 0 && event.type === 'toast') this.unheard.push(event)
    for (const listener of [...this.listeners]) {
      try {
        listener(event)
      } catch (error) {
        this.log(`A listener failed on ${event.type}: ${messageOf(error)}`)
      }
    }
  }

  private toast(level: 'info' | 'error', text: string, unitId?: string): void {
    this.emit({ type: 'toast', level, text, ...(unitId ? { unitId } : {}) })
  }

  private changed(urgent = false): void {
    if (this.closing) return
    this.store.save(() => this.state(), urgent)
    this.announce()
  }

  private announce(): void {
    this.snapshotDue = true
    this.scheduleEmit()
  }

  private addOp(unitId: string, op: TranscriptOp): void {
    if (this.closing) return
    const batch = this.outgoing.get(unitId) ?? []
    this.outgoing.set(unitId, batch)
    pushOp(batch, op)
    this.scheduleEmit()
  }

  private scheduleEmit(): void {
    this.emitTimer ??= setTimeout(() => this.sendAll(), Math.max(0, this.lastEmit + EMIT_INTERVAL - Date.now()))
  }

  private sendAll(): void {
    clearTimeout(this.emitTimer)
    this.emitTimer = undefined
    this.lastEmit = Date.now()
    for (const unitId of [...this.outgoing.keys()]) this.sendTranscripts(unitId)
    if (this.snapshotDue) {
      this.snapshotDue = false
      if (this.listeners.size > 0) this.emit({ type: 'snapshot', snapshot: this.snapshot() })
    }
  }

  private sendTranscripts(unitId: string): void {
    const ops = this.outgoing.get(unitId)
    if (!ops) return
    this.outgoing.delete(unitId)
    this.store.appendTranscript(unitId, ops)
    this.emit({ type: 'transcript', unitId, ops })
  }

  private startTicking(): void {
    let last = Date.now()
    this.ticker = setInterval(() => {
      const now = Date.now()
      // Nobody could have shown a sign of life while the computer was asleep.
      if (now - last > TICK_INTERVAL + SLEPT) for (const actor of this.units.values()) actor.restartPulse()
      last = now
      this.tick()
    }, TICK_INTERVAL)
    this.ticker.unref()
  }

  /* ------------------------------------------------------ load, save */

  private state(): StoredRealm {
    return {
      format: FORMAT,
      seed: this.seed,
      turn: this.turn,
      totals: this.totals,
      cities: this.cities,
      units: [...this.units.values()].map((actor) => actor.stored()),
      loops: this.loops.list(),
      acceptedChanges: this.acceptedChanges,
      settings: this.current,
    }
  }

  private async load(): Promise<void> {
    const [{ state, problem }, ledger] = await Promise.all([this.store.load(), this.store.readLedger()])
    this.pastTurns = ledger.turns
    this.pastLoops = ledger.loops
    // The ledger is written first, so what it calls closed is closed.
    const closed = new Set(ledger.loops.map((loop) => loop.id))
    this.loops = this.openBook(state?.loops.filter((loop) => !closed.has(loop.id)) ?? [])
    const lastTurn = ledger.turns.at(-1)?.number ?? 0

    if (state) {
      this.seed = state.seed
      this.totals = { ...this.totals, ...state.totals }
      this.current = restoreSettings(state.settings, this.current)
      if (!this.adapters.has(this.current.defaultEngine)) this.current.defaultEngine = this.adapters.keys().next().value ?? this.current.defaultEngine
      this.acceptedChanges = state.acceptedChanges ?? {}
      this.cities = state.cities
    }
    this.turn = state && state.turn.number > lastTurn ? state.turn : this.newTurn(lastTurn + 1)

    const interrupted: Unit[] = []
    for (const stored of state?.units ?? []) {
      if (!this.cities.some((city) => city.id === stored.unit.cityId)) continue
      if (this.recover(stored)) interrupted.push(stored.unit)
    }
    this.loops.close((loop) => !this.cities.some((city) => city.id === loop.cityId) || (loop.unitId !== undefined && !this.units.has(loop.unitId)), {
      how: 'resolved', by: 'agent', note: 'No longer on the map',
    })
    this.loops.wakeDue()

    if (problem) {
      this.log(problem)
      this.toast('error', problem)
    }
    this.changed(true)
    for (const city of this.cities) for (const dir of this.dirsOf(city)) void this.survey(dir, interrupted.find((unit) => this.dirOf(unit) === dir))
  }

  private openBook(loops: readonly Loop[]): LoopBook {
    return new LoopBook(
      {
        now: () => this.now(),
        turn: () => this.turn.number,
        opened: (loop) => {
          this.turn.loopsOpened++
          this.emit({ type: 'loop-opened', loop: structuredClone(loop) })
        },
        // The user put it off until now, which makes this the moment to bring it up again.
        woke: (loop) => this.emit({ type: 'loop-opened', loop: structuredClone(loop) }),
        closed: (loop) => {
          this.turn.loopsClosed++
          this.totals.loopsClosed++
          this.pastLoops.push(loop)
          this.store.appendLoop(loop)
        },
      },
      loops,
    )
  }

  /** Brings a stored unit back without its engine process. Returns whether it was in the middle of something. */
  private recover(stored: StoredUnit): boolean {
    const { unit } = stored
    const { requests, name } = unit
    const doing = unit.activity
    const helper = unit.escorts.find((escort) => escort.status === 'working')
    const waitingToStart = unit.queue.find((order) => stored.undelivered.includes(order.id))
    unit.requests = []
    unit.activity = ''
    unit.status = 'dormant'
    unit.escorts = unit.escorts.map((escort) => (escort.status === 'working' ? { ...escort, status: 'stopped' } : escort))
    this.enlist(stored)

    this.loops.close((loop) => loop.unitId === unit.id && (loop.requestId !== undefined || loop.kind === 'stalled'), {
      how: 'resolved', by: 'agent', note: 'Hexarch was closed',
    })
    if (!stored.busy && requests.length === 0 && !helper) return false
    const about = unit.objective ? ` It was working on: ${unit.objective}.` : ''
    const queued = unit.queue.length > 0 ? ` ${unit.queue.length} queued ${unit.queue.length === 1 ? 'order is' : 'orders are'} kept.` : ''
    const resume = ' Its session is kept: give it an order, such as "carry on", and it resumes where it was.'
    const waits = requests.map(describeWait)
    this.loops.open(
      {
        key: loopKey.unit('error', unit.id), kind: 'error', cityId: unit.cityId, unitId: unit.id,
        title: waits.length > 0
          ? `${name} was waiting for ${waits[0]}${waits.length > 1 ? ` and ${waits.length - 1} more` : ''} when Hexarch closed`
          : waitingToStart
            ? `${name} had not started yet when Hexarch closed: ${excerpt(waitingToStart.text)}`
            : `${name}${stored.busy || !helper ? '' : `'s helper ${helper.name}`} was still working when Hexarch closed`,
        detail: `${waits.length > 1 ? `It was waiting for ${waits.join('; ')}.` : doing ? `Last seen: ${doing}.` : ''}${about}${queued}${resume}`.trim(),
      },
      { news: true },
    )
    return true
  }
}

function contains(dir: string, path: string): boolean {
  const inside = relative(dir, path)
  return !inside.startsWith('..') && !isAbsolute(inside)
}

const isDirectory = (path: string): Promise<boolean> => stat(path).then((s) => s.isDirectory(), () => false)
