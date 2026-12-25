import { z } from 'zod'
import type { DeepPartial } from './util'
import type {
  EngineFeatures, EngineId, FileDiff, Loop, PastSession, RealmSnapshot, Settings, TranscriptItem, TranscriptOp, TurnRecord,
} from './types'

/**
 * Every way to change the realm. Clicks, the command bar and voice all end up as one of these, and
 * the main process validates them here, so nothing can do something another input could not.
 */

const id = z.string().min(1).max(200)
const engine = z.enum(['claude', 'codex', 'sim'])
const stance = z.enum(['plan', 'ask', 'edits', 'auto', 'full'])
const via = z.enum(['text', 'voice'])
const hex = z.object({ q: z.int(), r: z.int() })
const text = z.string().max(400_000)

const image = z.object({
  mediaType: z.enum(['image/png', 'image/jpeg', 'image/gif', 'image/webp']),
  data: z.string().max(20_000_000),
  name: z.string().max(300).optional(),
})

const config = z.object({ model: z.string().max(200).optional(), effort: z.string().max(40).optional(), stance })

const response = z.object({
  optionId: z.string().max(200).optional(),
  message: text.optional(),
  answers: z.record(z.string(), z.union([z.array(z.string()), z.string(), z.number(), z.boolean()])).optional(),
})

export const realmCommandSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('city.found'), path: z.string().min(1).max(4096), name: z.string().max(80).optional(), hex: hex.optional() }),
  z.object({ type: z.literal('city.rename'), cityId: id, name: z.string().min(1).max(80) }),
  /** Takes the project off the map and closes its units. Never touches files. */
  z.object({ type: z.literal('city.remove'), cityId: id }),
  z.object({ type: z.literal('city.refresh'), cityId: id }),
  /**
   * Commits everything in the directory. `state` is the one the shown diff came with: the commit is refused when the
   * files have changed since. Without it, the commit is refused while a unit is at work there.
   */
  z.object({ type: z.literal('city.commit'), cityId: id, unitId: id.optional(), message: z.string().min(1).max(20_000), state: z.string().max(200).optional() }),
  z.object({ type: z.literal('backlog.add'), cityId: id, text: text.min(1), images: z.array(image).max(10).optional() }),
  z.object({ type: z.literal('backlog.remove'), cityId: id, orderId: id }),
  z.object({ type: z.literal('backlog.assign'), cityId: id, orderId: id, unitId: id }),

  z.object({
    type: z.literal('unit.spawn'),
    cityId: id,
    engine: engine.optional(),
    name: z.string().min(1).max(40).optional(),
    config: config.partial().optional(),
    /** First order. Without one the unit waits for orders. */
    order: text.optional(),
    images: z.array(image).max(10).optional(),
    via: via.optional(),
    /** Give the unit its own git worktree and branch. */
    worktree: z.boolean().optional(),
    /** Adopt an existing engine session. */
    resumeSessionId: id.optional(),
    hex: hex.optional(),
  }),
  z.object({
    type: z.literal('unit.order'),
    unitId: id,
    text: text,
    images: z.array(image).max(10).optional(),
    via,
    /** What to do when the unit is mid-turn: fold it in now, or hold it until the turn is over. */
    whenBusy: z.enum(['steer', 'queue']).default('steer'),
  }),
  z.object({ type: z.literal('unit.unqueue'), unitId: id, orderId: id }),
  z.object({ type: z.literal('unit.interrupt'), unitId: id }),
  z.object({ type: z.literal('unit.respond'), unitId: id, requestId: id, response }),
  z.object({ type: z.literal('unit.configure'), unitId: id, patch: config.partial() }),
  z.object({ type: z.literal('unit.act'), unitId: id, actionId: id, args: z.record(z.string(), z.union([z.string(), z.boolean()])).default({}) }),
  /** Hands the unit to another engine, keeping its identity, place, transcript and work in progress. */
  z.object({
    type: z.literal('unit.swap'),
    unitId: id,
    engine,
    config: config.partial().optional(),
    /** Carry on right away instead of waiting for the next order. */
    carryOn: z.boolean().default(false),
  }),
  z.object({ type: z.literal('unit.rename'), unitId: id, name: z.string().min(1).max(40) }),
  z.object({ type: z.literal('unit.move'), unitId: id, hex }),
  /** Closes the unit. The engine's own session stays on disk; a dirty worktree is kept. */
  z.object({ type: z.literal('unit.disband'), unitId: id }),

  z.object({
    type: z.literal('loop.snooze'),
    loopId: id,
    snooze: z.union([z.object({ until: z.number() }), z.object({ untilTurn: z.int() })]),
  }),
  z.object({ type: z.literal('loop.wake'), loopId: id }),
  /** Closes a loop that has nothing to answer: report, reply, unfinished, error, stalled, changes. */
  z.object({ type: z.literal('loop.close'), loopId: id, note: z.string().max(2000).optional() }),

  z.object({ type: z.literal('turn.end'), force: z.boolean().default(false) }),

  z.object({ type: z.literal('settings.update'), patch: z.custom<DeepPartial<Settings>>((v) => typeof v === 'object' && v !== null) }),
  z.object({ type: z.literal('engines.probe') }),
])

export type RealmCommand = z.input<typeof realmCommandSchema>
export type ParsedRealmCommand = z.output<typeof realmCommandSchema>
export type CommandOf<T extends RealmCommand['type']> = Extract<RealmCommand, { type: T }>

/** `data` for the commands that produce something. */
export interface CommandData {
  cityId?: string
  unitId?: string
  /** From 'unit.act'. */
  action?: { message?: string; markdown?: string }
}

export type CommandResult = { ok: true; data: CommandData } | { ok: false; error: string }

export interface RealmQueries {
  transcript: { args: { unitId: string }; result: TranscriptItem[] }
  /** For an existing unit, or for an engine in a city before spawning. */
  features: { args: { unitId: string } | { engine: EngineId; cityId: string }; result: EngineFeatures }
  /** Uncommitted changes in the city, or in the unit's worktree. */
  /** `state` names exactly what is shown; pass it on to `city.commit`. */
  diff: { args: { cityId: string; unitId?: string }; result: { files: FileDiff[]; state: string } }
  pastSessions: { args: { cityId: string }; result: PastSession[] }
  /** Project files matching a query, for @mentions. */
  files: { args: { cityId: string; unitId?: string; query: string }; result: string[] }
  ledger: { args: Record<string, never>; result: { turns: TurnRecord[]; loops: Loop[] } }
}

export type RealmQuery = keyof RealmQueries

export type RealmEvent =
  | { type: 'snapshot'; snapshot: RealmSnapshot }
  | { type: 'transcript'; unitId: string; ops: TranscriptOp[] }
  | { type: 'loop-opened'; loop: Loop }
  /** Models, commands, MCP servers or actions changed; query 'features' again. */
  | { type: 'features-changed'; unitId: string }
  /** Something worth a passing message that is not a loop. */
  | { type: 'toast'; level: 'info' | 'error'; text: string; unitId?: string }
