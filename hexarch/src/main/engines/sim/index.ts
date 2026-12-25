/**
 * A coding agent that only pretends: no network, no tokens, the same behaviour for the same seed. It drives
 * the demo and the end-to-end tests, and is registered in demo mode only.
 *
 * An order can force what happens with a directive anywhere in its text. Several run one after another in
 * the same turn, and a directive in a steering order is added to the running turn.
 *
 *   [sim:build]          reads, edits a file (asks, depending on the stance), runs tests, reports
 *   [sim:permission]     always asks to run `npm install`
 *   [sim:question]       asks a two-part question
 *   [sim:plan]           proposes a plan and carries it out once approved
 *   [sim:form]           asks for structured input
 *   [sim:link]           asks the user to open a URL
 *   [sim:escorts]        three subagents at the same time
 *   [sim:reply]          finishes by asking something in prose
 *   [sim:report]         finishes with a short report
 *   [sim:unfinished]     stops with todos open
 *   [sim:failing-tests]  a command fails, ends with a question
 *   [sim:compaction]     compacts the conversation
 *   [sim:error]          the turn fails, the session survives
 *   [sim:crash]          the turn fails and the engine process is gone
 *   [sim:stall]          goes silent until steered or interrupted
 */
import { access, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import type { EngineAdapter, EngineEvent, EngineSession, EngineSink, OrderInput } from '@shared/engine'
import type {
  ActionDescriptor, ActionResult, ContextGauge, EngineFeatures, EngineStatus, PastSession, RequestResponse, TranscriptItem, UnitConfig,
} from '@shared/types'
import { excerpt } from '@shared/util'
import { isInside } from '../../urls'
import { demoCities, genericJob, type Job } from './jobs'
import { Random, stableUuid } from './random'
import { chooseScenario, directives, scenarios, type Assignment } from './scenarios'
import { Crash, Interrupted, Turn, type TurnHost } from './turn'

export interface SimOptions {
  /** Edits are written to disk below this directory and nowhere else. */
  sandboxDir: string
  seed?: number
  /** Speed factor; Infinity for tests. */
  pace?: number
}

interface StoredSession {
  id: string
  cwd: string
  title: string
  updatedAt: number
  history: TranscriptItem[]
}

interface Work {
  jobs: Job[]
  writable: boolean
}

const NAME = 'Simulated agent'
const CONTEXT_WINDOW = 200_000
const DEFAULT_MODEL = 'sim-standard'
const UNTITLED = 'New session'

export function createSimAdapter({ sandboxDir, seed = 1, pace = 1 }: SimOptions): EngineAdapter {
  const stored = new Map<string, StoredSession>()
  const live = new Set<SimSession>()
  const opened = new Map<string, number>()

  const fork = (from: StoredSession): string => {
    const id = stableUuid(from.id, 'fork', stored.size)
    stored.set(id, { ...from, id, title: `${from.title} (fork)`, updatedAt: Date.now(), history: [...from.history] })
    return id
  }

  return {
    id: 'sim',
    name: NAME,

    probe: async (): Promise<EngineStatus> => ({ id: 'sim', name: NAME, installed: true, version: 'demo', signedIn: true }),

    async open({ unitId, cwd, config, resume, title }, sink) {
      const work = await findWork(cwd, sandboxDir)
      const count = (opened.get(unitId) ?? 0) + 1
      opened.set(unitId, count)
      const id = resume ?? stableUuid(seed, unitId, cwd, count)
      const store = stored.get(id) ?? { id, cwd, title: title ?? UNTITLED, updatedAt: Date.now(), history: [] }
      stored.set(id, store)
      const session: SimSession = new SimSession({ store, sink, seed, pace, config, work, fork: () => fork(store), onGone: () => live.delete(session) })
      live.add(session)
      sink({ type: 'session', sessionId: id, model: config.model ?? DEFAULT_MODEL })
      sink({ type: 'context', context: { ...session.context } })
      return session
    },

    features: async () => features(),

    async listSessions(cwd): Promise<PastSession[]> {
      return [...stored.values(), pastSession(cwd)]
        .filter((session) => session.cwd === cwd)
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .map(({ id, title, updatedAt }) => ({ engine: 'sim', sessionId: id, title, updatedAt, cwd }))
    },

    async readSession(sessionId, cwd) {
      const past = pastSession(cwd)
      const history = stored.get(sessionId)?.history ?? (past.id === sessionId ? past.history : [])
      return history.map((item) => (item.type === 'user' ? { ...item, via: 'history' } : item))
    },

    // There is no real agent to attach to, so this says so and echoes.
    terminalCommand: async () => ({
      file: '/bin/sh',
      args: ['-c', String.raw`printf 'Simulated agent (demo)\nA real unit opens the terminal UI of its engine here.\n\n> '; while IFS= read -r line; do printf 'You said: %s\n> ' "$line"; done`],
      env: { PATH: '/usr/bin:/bin', HOME: homedir(), LANG: 'en_US.UTF-8' },
    }),

    async dispose() {
      await Promise.all([...live].map((session) => session.close()))
    },
  }
}

async function findWork(cwd: string, sandboxDir: string): Promise<Work> {
  // Resolved, so that a link inside the demo directory cannot lead to a real project.
  const resolve = (path: string): Promise<string> => realpath(path).catch(() => path)
  if (!isInside(await resolve(sandboxDir), await resolve(cwd))) return { jobs: [genericJob], writable: false }
  // A worktree has another directory name, so the project is recognised by its files.
  for (const { jobs } of demoCities) {
    if (await access(join(cwd, jobs[0]!.edit.file)).then(() => true, () => false)) return { jobs, writable: true }
  }
  return { jobs: [genericJob], writable: false }
}

/** Something to adopt in the "past sessions" list. */
function pastSession(cwd: string): StoredSession {
  const id = stableUuid('past', cwd)
  const job = demoCities.find((city) => city.dir === basename(cwd))?.jobs[0] ?? genericJob
  const at = Date.now() - 26 * 60 * 60 * 1000
  const title = `How does ${job.read} work?`
  return {
    id, cwd, title, updatedAt: at,
    history: [
      { type: 'user', id: `${id}:1`, at, text: title, via: 'history' },
      { type: 'tool', id: `${id}:2`, at, name: 'Read', kind: 'read', title: job.read, status: 'done' },
      { type: 'assistant', id: `${id}:3`, at, text: job.thought },
    ],
  }
}

interface SessionInit {
  store: StoredSession
  sink: EngineSink
  seed: number
  pace: number
  config: UnitConfig
  work: Work
  fork(): string
  onGone(): void
}

class SimSession implements EngineSession {
  readonly context: ContextGauge = { used: 14_000, window: CONTEXT_WINDOW }
  readonly #init: SessionInit
  readonly #granted = new Set<string>()
  readonly #jobsDone = new Set<string>()
  #config: UnitConfig
  #running: { turn: Turn; done: Promise<void> } | undefined
  #turns = 0
  #gone = false

  constructor(init: SessionInit) {
    this.#init = init
    this.#config = init.config
  }

  get sessionId(): string {
    return this.#init.store.id
  }

  async send(input: OrderInput): Promise<void> {
    this.#assertAlive()
    const { store } = this.#init
    // A turn that is already ending does not take the order; it then starts a turn of its own.
    while (this.#running && !this.#running.turn.steer(input)) await this.#running.done
    this.#assertAlive()
    this.#record({ type: 'user', id: input.id, at: Date.now(), text: input.text, images: input.images, via: 'text' })
    if (this.#running) return
    if (store.title === UNTITLED) store.title = excerpt(input.text) || UNTITLED
    this.#start(input, (turn) => this.#play(turn, input.text))
  }

  async interrupt(): Promise<void> {
    const running = this.#running
    if (!running) return
    running.turn.abort()
    await running.done
  }

  async respond(requestId: string, response: RequestResponse): Promise<void> {
    if (!this.#running) throw new Error('This request is no longer open.')
    this.#running.turn.respond(requestId, response)
  }

  async configure(patch: Partial<UnitConfig>): Promise<void> {
    this.#assertAlive()
    this.#config = { ...this.#config, ...patch }
    this.#emit({ type: 'config', patch })
  }

  features = async (): Promise<EngineFeatures> => features()

  async act(actionId: string, args: Record<string, string | boolean>): Promise<ActionResult> {
    this.#assertAlive()
    const action = actions.find((candidate) => candidate.id === actionId)
    if (!action) throw new Error('The simulated agent cannot do that.')
    if (action.needsIdle && this.#running) throw new Error(`Wait until the turn is over to use “${action.label}”.`)
    const { store, fork } = this.#init
    const order = (text: string): OrderInput => ({ id: stableUuid(store.id, actionId, Date.now(), this.#turns), text })
    switch (action.id) {
      case 'compact':
        this.#start(order(''), (turn) => scenarios.compaction(turn, this.#assign(turn)))
        return { message: 'Compacting the conversation' }
      case 'review':
        this.#start(order(`Review ${args.target ?? 'the changes'}`), (turn) => scenarios.escorts(turn, this.#assign(turn)))
        return { message: 'Review started' }
      case 'fork':
        return { message: 'Conversation forked', forkedSessionId: fork() }
      case 'rewind': {
        const index = store.history.findIndex((item) => item.id === args.checkpoint)
        if (index < 0) throw new Error('That message is not part of this session.')
        store.history.length = index
        return { message: 'Conversation rewound', rewoundToItemId: String(args.checkpoint) }
      }
      default:
        return {
          markdown: `**${store.title}**\n\n- Session: \`${store.id}\`\n- Turns: ${this.#turns}\n- Context: ${this.context.used.toLocaleString('en')} of ${CONTEXT_WINDOW.toLocaleString('en')} tokens\n\nSimulated: nothing was sent anywhere.`,
        }
    }
  }

  async close(): Promise<void> {
    if (this.#gone) return
    this.#gone = true
    await this.interrupt()
    this.#leave()
  }

  async #play(turn: Turn, text: string): Promise<void> {
    const names = directives(text)
    if (names.length === 0) names.push(chooseScenario(turn))
    for (let name = names.shift(); name; name = names.shift()) {
      await turn.pause(300)
      await scenarios[name](turn, this.#assign(turn))
      // Steers that came after the scenario's last step still belong to this turn.
      for (let late = turn.takeSteers(); late.length > 0; late = turn.takeSteers()) {
        names.push(...late.flatMap((steer) => directives(steer.text)))
        const words = late.map((steer) => steer.text.replace(/\[sim:[a-z-]+\]/g, '').trim()).filter(Boolean)
        if (words.length > 0) await turn.say(`Also noted: ${words.join(' ')}`)
      }
    }
    turn.seal()
  }

  #start(order: OrderInput, play: (turn: Turn) => Promise<void>): void {
    const { store, seed, pace } = this.#init
    // Fresh for each turn, so what it does depends on the order and not on the timing of earlier ones.
    const rng = new Random(seed, basename(store.cwd), ++this.#turns, order.text)
    const session = this
    const host: TurnHost = {
      emit: (event) => this.#emit(event),
      cwd: store.cwd, rng, pace,
      context: this.context,
      granted: this.#granted,
      get stance() { return session.#config.stance },
      set stance(stance) { session.#config = { ...session.#config, stance } },
    }
    const turn = new Turn(host, order)
    // Off the caller's stack: send() returns before the first event, as with a real process.
    const done = new Promise<void>((resolve) => setImmediate(resolve)).then(() => this.#run(turn, play))
    this.#running = { turn, done }
  }

  async #run(turn: Turn, play: (turn: Turn) => Promise<void>): Promise<void> {
    let outcome: Parameters<Turn['end']> = ['completed']
    let crashed = false
    turn.begin()
    try {
      await play(turn)
    } catch (error) {
      crashed = error instanceof Crash
      outcome = error instanceof Interrupted ? ['interrupted'] : ['error', error instanceof Error ? error.message : String(error)]
    }
    // Cleared first: whoever reacts to 'turn-ended' by sending the next order must get a new turn.
    this.#running = undefined
    if (crashed) this.#gone = true
    turn.end(...outcome)
    if (crashed) this.#leave(outcome[1])
  }

  /** The job that fits the order best, preferring ones this session has not done yet. */
  #assign(turn: Turn): Assignment {
    const { jobs, writable } = this.#init.work
    const words = new Set(turn.order.toLowerCase().match(/[a-z]{3,}/g))
    const scored = jobs.map((job) => {
      const matches = job.words.split(' ').filter((word) => words.has(word)).length
      return { job, score: matches - (this.#jobsDone.has(job.id) ? 0.5 : 0) + turn.rng.next() * 0.4 }
    })
    const { job } = scored.reduce((best, next) => (next.score > best.score ? next : best))
    this.#jobsDone.add(job.id)
    return { job, writable }
  }

  #leave(error?: string): void {
    this.#init.onGone()
    this.#init.sink({ type: 'closed', ...(error ? { error } : {}) })
  }

  #emit(event: EngineEvent): void {
    if (event.type === 'transcript' && event.op.op === 'upsert') this.#record(event.op.item)
    this.#init.sink(event)
  }

  #record(item: TranscriptItem): void {
    const { store } = this.#init
    store.updatedAt = Date.now()
    const index = store.history.findLastIndex((known) => known.id === item.id)
    if (index < 0) store.history.push(item)
    else store.history[index] = item
  }

  #assertAlive(): void {
    if (this.#gone) throw new Error('The simulated agent is not running.')
  }
}

const actions: ActionDescriptor[] = [
  { id: 'compact', label: 'Compact', description: 'Summarise the conversation to free up context', icon: 'compact', needsIdle: true },
  {
    id: 'review', label: 'Review', description: 'Send out escorts to look for problems', icon: 'review', needsIdle: true,
    args: [{ name: 'target', label: 'What to review', type: 'select', required: true, options: [{ value: 'uncommitted changes', label: 'Uncommitted changes' }, { value: 'the last commit', label: 'The last commit' }] }],
  },
  { id: 'fork', label: 'Fork', description: 'Continue this conversation in a second unit', icon: 'fork' },
  {
    id: 'rewind', label: 'Rewind', description: 'Go back to before one of your messages. Files are not changed.', icon: 'rewind', danger: true, needsIdle: true,
    args: [{ name: 'checkpoint', label: 'Go back to', type: 'checkpoint', required: true }],
  },
  { id: 'status', label: 'Session details', description: 'Session id, turns and context', icon: 'gauge' },
]

function features(): EngineFeatures {
  return {
    models: [
      { id: DEFAULT_MODEL, name: 'Standard (simulated)', description: 'Pretends at a normal pace', efforts: ['low', 'medium', 'high'], isDefault: true },
      { id: 'sim-small', name: 'Small (simulated)', description: 'Pretends just as well' },
    ],
    stances: [
      { id: 'plan', nativeName: 'plan', description: 'Reads and proposes a plan', available: true },
      { id: 'ask', nativeName: 'ask', description: 'Asks before edits and commands', available: true },
      { id: 'edits', nativeName: 'edits', description: 'Edits freely, asks before commands', available: true },
      { id: 'auto', nativeName: 'auto', description: 'Asks only when something looks risky', available: true },
      { id: 'full', nativeName: 'full', description: 'Never asks', available: true },
    ],
    commands: Object.keys(scenarios).map((name) => ({ name: `[sim:${name}]`, description: 'Forces this scenario' })),
    actions: structuredClone(actions),
    agents: [
      { name: 'Explorer', description: 'Finds its way around the code' },
      { name: 'Reviewer', description: 'Looks for bugs' },
      { name: 'Historian', description: 'Reads the git history' },
    ],
    mcpServers: [{ name: 'tracker', status: 'connected', tools: 4 }, { name: 'design', status: 'needs-auth' }],
    account: { label: 'Demo', plan: 'Simulated' },
  }
}
