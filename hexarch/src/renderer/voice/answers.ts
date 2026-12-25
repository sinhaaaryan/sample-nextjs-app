import type { City, Loop, RealmSnapshot, Unit } from '@shared/types'
import { excerpt } from '@shared/util'

export const ENGINE_NAMES = { claude: 'Claude', codex: 'Codex', sim: 'the simulator' } as const

export const list = (items: readonly string[], joiner = 'and'): string =>
  items.length < 2 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} ${joiner} ${items.at(-1)}`

export const count = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`

export const sentence = (text: string): string => (/[.!?…]$/.test(text) ? text : `${text}.`)

/** Open loops that keep the turn from ending, most pressing first. */
export const pressing = (snapshot: RealmSnapshot): Loop[] => snapshot.loops.filter((loop) => loop.state === 'open' && loop.weight !== 'housekeeping')

export function loopOwner(loop: Loop, snapshot: RealmSnapshot): string {
  return snapshot.units.find((unit) => unit.id === loop.unitId)?.name ?? snapshot.cities.find((city) => city.id === loop.cityId)?.name ?? 'Someone'
}

function loopLine(loop: Loop, snapshot: RealmSnapshot): string {
  const who = loopOwner(loop, snapshot)
  switch (loop.kind) {
    case 'permission': return `${who} needs approval`
    case 'question': return `${who} has a question`
    case 'plan': return `${who} has a plan to review`
    case 'form': return `${who} needs details`
    case 'error': return `${who} hit an error`
    case 'reply': return `${who} is waiting for a reply`
    case 'unfinished': return `${who} stopped early`
    case 'report': return `${who} has a report`
    case 'stalled': return `${who} went quiet`
    case 'changes': return `${who} has uncommitted work`
  }
}

export function describeUnit(unit: Unit, snapshot: RealmSnapshot): string {
  const loop = snapshot.loops.find((l) => l.unitId === unit.id && l.state === 'open')
  const goal = unit.objective ? `"${excerpt(unit.objective, 90)}"` : ''
  const steps = unit.todos.length ? ` ${unit.todos.filter((todo) => todo.status === 'done').length} of ${count(unit.todos.length, 'step')} done.` : ''
  const queued = unit.queue.length ? ` ${count(unit.queue.length, 'order')} queued.` : ''
  switch (unit.status) {
    case 'working': return `${unit.name} is working${goal && ` on ${goal}`}. ${unit.activity ? sentence(unit.activity) : ''}${steps}${queued}`.replace(/ {2,}/g, ' ').trim()
    case 'starting': return `${unit.name} is starting up.${queued}`
    case 'waiting': return `${unit.name} is waiting for you: ${sentence(unit.requests[0]?.title ?? loop?.title ?? 'an answer')}${queued}`
    case 'failed': return `${unit.name} hit an error: ${sentence(unit.error ?? loop?.title ?? 'no details')}`
    case 'idle':
    case 'dormant': return `${unit.name} is idle.${loop ? ` ${sentence(loop.title)}` : goal ? ` Last order: ${goal}.` : ''}`
  }
}

export function describeCity(city: City, snapshot: RealmSnapshot): string {
  const units = snapshot.units.filter((unit) => unit.cityId === city.id)
  const parts = [units.length ? `${city.name}: ${list(units.map((unit) => `${unit.name} is ${unit.status === 'dormant' ? 'idle' : unit.status}`))}.` : `${city.name} has no units.`]
  if (city.git?.changedFiles) parts.push(`${count(city.git.changedFiles, 'changed file')} on ${city.git.branch}.`)
  if (city.backlog.length) parts.push(`${count(city.backlog.length, 'order')} in the backlog.`)
  return parts.join(' ')
}

export type Activity = 'working' | 'idle' | 'waiting' | 'failed'

const isDoing = (unit: Unit, activity: Activity): boolean =>
  activity === 'working' ? unit.status === 'working' || unit.status === 'starting'
  : activity === 'idle' ? unit.status === 'idle' || unit.status === 'dormant'
  : unit.status === activity

const DOING = { working: 'working', idle: 'idle', waiting: 'waiting for you', failed: 'stuck on an error' } as const

export function whoIs(activity: Activity, snapshot: RealmSnapshot): string {
  const units = snapshot.units.filter((unit) => isDoing(unit, activity))
  if (units.length === 0) return `Nobody is ${DOING[activity]}.`
  return `${count(units.length, 'unit')} of ${snapshot.units.length} ${units.length === 1 ? 'is' : 'are'} ${DOING[activity]}: ${list(units.map((unit) => unit.name))}.`
}

export function spending(snapshot: RealmSnapshot): string {
  const { totals, turn } = snapshot
  const tokens = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)} million tokens` : n >= 1000 ? `${Math.round(n / 1000)} thousand tokens` : count(n, 'token'))
  return `$${totals.costUsd.toFixed(2)} and ${tokens(totals.tokens)} so far, $${turn.costUsd.toFixed(2)} of it this turn.`
}

export function whatNeedsYou(snapshot: RealmSnapshot): string {
  const loops = pressing(snapshot)
  if (loops.length === 0) return 'Nothing needs you.'
  const lines = loops.slice(0, 4).map((loop) => `${loopLine(loop, snapshot)}: ${excerpt(loop.title, 90)}`)
  const more = loops.length - lines.length
  return `${count(loops.length, 'thing')} ${loops.length === 1 ? 'needs' : 'need'} you. ${lines.map(sentence).join(' ')}${more ? ` And ${more} more.` : ''}`
}

export function briefing(snapshot: RealmSnapshot): string {
  const working = snapshot.units.filter((unit) => isDoing(unit, 'working'))
  const idle = snapshot.units.filter((unit) => isDoing(unit, 'idle')).length
  const parts = [`Turn ${snapshot.turn.number}.`, whatNeedsYou(snapshot)]
  if (working.length) parts.push(`${list(working.slice(0, 5).map((unit) => unit.name))}${working.length > 5 ? ` and ${working.length - 5} more` : ''} ${working.length === 1 ? 'is' : 'are'} working.`)
  if (idle) parts.push(`${idle} idle.`)
  return parts.join(' ')
}
