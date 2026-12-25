import type { RealmCommand } from '@shared/commands'
import type { Loop, RealmSnapshot } from '@shared/types'

/** What the turn button does when pressed. */
export type TurnButtonMode =
  | 'go' // fly to `loopId`
  | 'read' // the focused report has been read: close it and move on
  | 'stay' // the focused loop is the only one left and needs a real answer
  | 'end'

export interface TurnButtonState {
  mode: TurnButtonMode
  label: string
  detail: string
  tone: 'blocking' | 'attention' | 'clear'
  loopId?: string
}

type Names = Pick<RealmSnapshot, 'units' | 'cities'>

/** Loops the walk covers: open and not just answered. Snapshot order is most pressing first. */
export function openLoops(loops: readonly Loop[], handled: ReadonlySet<string> = new Set()): Loop[] {
  return loops.filter((l) => l.state === 'open' && !handled.has(l.id))
}

/** Loops that hold up the end of the turn. */
export const needing = (loops: readonly Loop[]): Loop[] => loops.filter((l) => l.weight !== 'housekeeping')

export const unitName = (names: Names, unitId: string | undefined): string | undefined =>
  names.units.find((u) => u.id === unitId)?.name

export function loopOwner(loop: Loop, names: Names): string {
  return unitName(names, loop.unitId) ?? names.cities.find((c) => c.id === loop.cityId)?.name ?? 'Someone'
}

/** The next thing to do, as an instruction or a plain fact. */
export function loopHeadline(loop: Loop, names: Names): string {
  const who = loopOwner(loop, names)
  switch (loop.kind) {
    case 'permission': return `${who} needs approval`
    case 'question': return `${who} has a question`
    case 'plan': return `Review ${possessive(who)} plan`
    case 'form': return `${who} needs details`
    case 'error': return `${who} hit an error`
    case 'reply': return `Reply to ${who}`
    case 'unfinished': return `${who} stopped early`
    case 'report': return `Read ${possessive(who)} report`
    case 'stalled': return `${who} went quiet`
    case 'changes': return `Uncommitted work: ${who}`
  }
}

/** The loop's own line without the name the headline above it already says. */
export function loopSubtitle(loop: Loop, names: Names): string {
  const who = loopOwner(loop, names)
  if (!loop.title.startsWith(`${who} `)) return loop.title
  const rest = loop.title.slice(who.length + 1).replace(/^(asks|has a plan ready|finished): /, '')
  return rest.charAt(0).toUpperCase() + rest.slice(1)
}

export const possessive = (name: string): string => (/s$/i.test(name) ? `${name}’` : `${name}’s`)

/**
 * The loop after `currentId` when stepping through by hand. Wraps around.
 * With nothing focused it starts at the most pressing one.
 */
export function stepLoop(order: readonly Loop[], currentId: string | undefined, step: 1 | -1 = 1): Loop | undefined {
  if (order.length === 0) return undefined
  const index = order.findIndex((l) => l.id === currentId)
  if (index === -1) return order[step === 1 ? 0 : order.length - 1]
  return order[(index + step + order.length) % order.length]
}

/**
 * Where to go after answering `closed`. The most pressing loop the user has not already stepped
 * past, so skipping one does not bring it straight back. Housekeeping only follows housekeeping:
 * the walk ends once nothing holds up the turn.
 */
export function afterAnswer(loops: readonly Loop[], closed: Loop, passed: ReadonlySet<string>): Loop | undefined {
  const rest = loops.filter((l) => l.id !== closed.id)
  const pressing = needing(rest)
  const pool = pressing.length > 0 || closed.weight !== 'housekeeping' ? pressing : rest
  return pool.find((l) => !passed.has(l.id)) ?? pool[0]
}

export const ARM_MS = 350

/**
 * Cards follow each other without a pause, so a press meant for the last one could answer the next.
 * Nothing is accepted until a card has been on screen this long.
 */
export const seenLongEnough = (shownAt: number | undefined, pressedAt: number): boolean =>
  shownAt !== undefined && pressedAt - shownAt >= ARM_MS

export function turnButton(
  snapshot: Pick<RealmSnapshot, 'units' | 'cities' | 'turn'>,
  open: readonly Loop[],
  focusedId: string | undefined,
): TurnButtonState {
  const pressing = needing(open)
  const focused = open.find((l) => l.id === focusedId)
  const others = pressing.filter((l) => l.id !== focusedId)

  if (focused?.kind === 'report') {
    return { mode: 'read', label: 'Mark as read', detail: others.length ? `then ${needYou(others.length)}` : 'nothing after this', tone: 'attention', loopId: focused.id }
  }
  if (focused && others.length > 0) {
    const next = stepLoop(pressing, focused.id)!
    return { mode: 'go', label: needYou(others.length), detail: `skip to: ${loopHeadline(next, snapshot)}`, tone: toneOf(next), loopId: next.id }
  }
  if (focused && pressing.length > 0) {
    return { mode: 'stay', label: loopHeadline(focused, snapshot), detail: 'the last one', tone: toneOf(focused), loopId: focused.id }
  }
  const top = pressing[0]
  if (top) {
    const more = pressing.length - 1
    return { mode: 'go', label: loopHeadline(top, snapshot), detail: more ? needYou(more) : 'the only one left', tone: toneOf(top), loopId: top.id }
  }
  const working = snapshot.units.filter((u) => u.status === 'working').length
  return { mode: 'end', label: 'End turn', detail: working ? `${working} still working` : `turn ${snapshot.turn.number}`, tone: 'clear' }
}

/** The colour of what pressing it leads to. */
const toneOf = (loop: Loop): TurnButtonState['tone'] => (loop.weight === 'blocking' ? 'blocking' : 'attention')

const needYou = (n: number): string => `${n} more need${n === 1 ? 's' : ''} you`

export const standingRequest = (loop: Loop, units: RealmSnapshot['units']): boolean =>
  units.find((u) => u.id === loop.unitId)?.requests.find((r) => r.id === loop.requestId)?.standing === true

/** Whether a command given elsewhere (command bar, voice) deals with this loop, so the walk can move on. */
export function settles(command: RealmCommand, loop: Loop, standing = false): boolean {
  switch (command.type) {
    case 'unit.respond': return command.requestId === loop.requestId
    case 'loop.close':
    case 'loop.snooze': return command.loopId === loop.id
    case 'city.commit': return loop.kind === 'changes' && command.cityId === loop.cityId && command.unitId === loop.unitId
    case 'unit.interrupt': return loop.kind === 'stalled' && command.unitId === loop.unitId
    case 'unit.disband': return command.unitId === loop.unitId
    case 'unit.order': return command.unitId === loop.unitId && (!loop.requestId || standing) && loop.kind !== 'changes'
    case 'unit.swap': return command.unitId === loop.unitId && loop.kind === 'error'
    default: return false
  }
}
