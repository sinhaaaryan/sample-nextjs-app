import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { EngineAdapter, EngineEvent, EngineSession, OpenOptions } from '@shared/engine'
import type { PendingRequest, RequestResponse, TranscriptItem } from '@shared/types'
import { createCodexAdapter } from '../index'
import { startMockResponses, type MockResponses } from './mock-responses'

export const MCP_SERVER = resolve(__dirname, 'mock-mcp.mjs')

export interface Rig {
  adapter: EngineAdapter
  mock: MockResponses
  cwd: string
  home: string
  units: TestUnit[]
  logs: string[]
  /** Another adapter on the same Codex home, as after a restart of the app. */
  restart(): Promise<void>
  open(options?: Partial<OpenOptions>): Promise<TestUnit>
  close(): Promise<void>
}

/** A real codex in a home of its own, talking to a scripted model on this machine. */
export async function startRig(binary: string, { model, config = '', features = [], signedOut = false }: { model: string; config?: string; features?: string[]; signedOut?: boolean }): Promise<Rig> {
  const mock = await startMockResponses()
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'hexarch-codex-')))
  const cwd = join(home, 'project')
  mkdirSync(cwd)
  mkdirSync(join(home, 'tmp'))
  writeFileSync(
    join(home, 'config.toml'),
    `model = "${model}"
model_provider = "${signedOut ? 'openai' : 'mock'}"
check_for_update_on_startup = false
cli_auth_credentials_store = "file" # Never the keychain of whoever runs this.
[analytics]
enabled = false
[features]
plugins = false # Would download the plugin catalogue.
${features.map((feature) => `${feature} = true`).join('\n')}
[model_providers.mock]
name = "Mock"
base_url = "${mock.url}"
wire_api = "responses"
request_max_retries = 0
stream_max_retries = 0
[projects."${cwd}"]
trust_level = "trusted"
${config}
`,
  )
  const logs: string[] = []
  const create = () =>
    createCodexAdapter({
      resolveBinary: async () => binary,
      env: async () => ({ PATH: process.env.PATH ?? '', HOME: home, CODEX_HOME: home, TMPDIR: join(home, 'tmp') }),
      log: (message) => logs.push(message),
    })
  const rig: Rig = {
    adapter: create(),
    mock,
    cwd,
    home,
    units: [],
    logs,
    restart: async () => {
      await rig.adapter.dispose()
      rig.adapter = create()
    },
    open: async (options = {}) => {
      const unit = new TestUnit()
      rig.units.push(unit)
      await unit.start(rig.adapter, { unitId: randomUUID(), cwd, config: { stance: 'edits' }, ...options })
      return unit
    },
    close: async () => {
      await rig.adapter.dispose()
      await mock.close()
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    },
  }
  return rig
}

/** Records a session's events and checks the rules every adapter has to follow while they arrive. */
export class TestUnit {
  readonly events: EngineEvent[] = []
  readonly items = new Map<string, TranscriptItem>()
  readonly requests = new Map<string, PendingRequest>()
  readonly violations: string[] = []
  session!: EngineSession
  turns = 0
  ended = 0
  private readonly waiting = new Set<() => void>()
  private closed = false

  async start(adapter: EngineAdapter, options: OpenOptions): Promise<void> {
    this.session = await adapter.open(options, (event) => this.record(event))
  }

  get working(): boolean {
    return this.turns > this.ended
  }

  /** Sends an order and returns its id. */
  async send(text: string, images?: { mediaType: 'image/png'; data: string }[]): Promise<string> {
    const id = randomUUID()
    await this.session.send({ id, text, ...(images ? { images } : {}) })
    return id
  }

  /** Sends an order and waits for the end of its turn. */
  async run(text: string): Promise<Extract<EngineEvent, { type: 'turn-ended' }>> {
    const from = this.events.length
    await this.send(text)
    return this.next('turn-ended', () => true, from)
  }

  /** The first event of a type since `from`, by default since the beginning. */
  async next<T extends EngineEvent['type']>(type: T, matches: (event: Extract<EngineEvent, { type: T }>) => boolean = () => true, from = 0): Promise<Extract<EngineEvent, { type: T }>> {
    const find = () => this.events.slice(from).find((event) => event.type === type && matches(event as Extract<EngineEvent, { type: T }>))
    await this.until(() => find() !== undefined, `${type} event`)
    return find() as Extract<EngineEvent, { type: T }>
  }

  /** The next request to be open, answered or not by the test. */
  async request<K extends PendingRequest['kind']>(kind: K): Promise<Extract<PendingRequest, { kind: K }>> {
    const find = () => [...this.requests.values()].find((request) => request.kind === kind)
    await this.until(() => find() !== undefined, `${kind} request`)
    return find() as Extract<PendingRequest, { kind: K }>
  }

  async answer<K extends PendingRequest['kind']>(kind: K, response: RequestResponse): Promise<Extract<PendingRequest, { kind: K }>> {
    const request = await this.request(kind)
    await this.session.respond(request.id, response)
    return request
  }

  async until(condition: () => boolean, what: string, ms = 20_000): Promise<void> {
    if (condition()) return
    await new Promise<void>((resolve, reject) => {
      const check = () => {
        if (!condition()) return
        clearTimeout(timer)
        this.waiting.delete(check)
        resolve()
      }
      const timer = setTimeout(() => {
        this.waiting.delete(check)
        reject(new Error(`No ${what}. Last events:\n${this.events.slice(-12).map((event) => JSON.stringify(event).slice(0, 300)).join('\n')}`))
      }, ms)
      this.waiting.add(check)
    })
  }

  of<T extends TranscriptItem['type']>(type: T): Extract<TranscriptItem, { type: T }>[] {
    return [...this.items.values()].filter((item): item is Extract<TranscriptItem, { type: T }> => item.type === type)
  }

  /** What the agent said, without its subagents. */
  get said(): string[] {
    return this.of('assistant').filter((item) => !item.escortId).map((item) => item.text)
  }

  private record(event: EngineEvent): void {
    if (this.closed) this.violations.push(`${event.type} after closed`)
    this.events.push(event)
    switch (event.type) {
      case 'turn-started':
        if (this.working) this.violations.push('turn-started twice')
        this.turns++
        break
      case 'turn-ended':
        if (!this.working) this.violations.push('turn-ended without a turn')
        this.ended++
        for (const request of this.requests.values()) {
          if (!request.standing && !request.escortId) this.violations.push(`${request.kind} request open after the turn`)
        }
        for (const item of this.items.values()) {
          if ('streaming' in item && item.streaming && !item.escortId) this.violations.push(`${item.id} still streaming after the turn`)
        }
        break
      case 'request':
        this.requests.set(event.request.id, event.request)
        if (event.request.standing && !this.working) this.violations.push('standing request announced after its turn')
        break
      case 'request-resolved':
        if (!this.requests.delete(event.requestId)) this.violations.push('unknown request resolved')
        break
      case 'closed':
        if (this.working) this.violations.push('closed during a turn')
        if (this.requests.size) this.violations.push('closed with open requests')
        this.closed = true
        break
      case 'transcript':
        this.apply(event.op)
        break
    }
    for (const check of [...this.waiting]) check()
  }

  private apply(op: Extract<EngineEvent, { type: 'transcript' }>['op']): void {
    if (op.op === 'reset') return this.items.clear()
    if (op.op === 'upsert') {
      if (op.item.type === 'turn-end' || op.item.type === 'user') this.violations.push(`live ${op.item.type} item`)
      this.items.set(op.item.id, op.item)
      return
    }
    const item = this.items.get(op.itemId) as ({ text?: string; output?: string } & TranscriptItem) | undefined
    if (!item) return void this.violations.push(`append to unknown item ${op.itemId}`)
    this.items.set(op.itemId, { ...item, [op.field]: (item[op.field] ?? '') + op.text } as TranscriptItem)
  }
}
