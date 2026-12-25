import type { EngineId, GitState, LoopKind, LoopWeight, Stance, Unit, UnitStatus } from '@shared/types'

export function tokens(n: number): string {
  if (n < 1000) return String(Math.round(n))
  if (n < 99_950) return `${trim(n / 1000)}k`
  if (n < 999_500) return `${Math.round(n / 1000)}k`
  return `${trim(n / 1_000_000)}M`
}

const trim = (n: number): string => n.toFixed(1).replace(/\.0$/, '')

export function money(usd: number): string {
  if (usd > 0 && usd < 0.01) return '<$0.01'
  return usd >= 1000 ? `$${Math.round(usd).toLocaleString('en-US')}` : `$${usd.toFixed(2)}`
}

export const COST_NOTE = 'An estimate at API prices. It is not what you pay if you use a subscription.'

/** "now", "4m", "2h", "3d". */
export function age(since: number, now: number): string {
  const minutes = Math.floor(Math.max(0, now - since) / 60_000)
  if (minutes < 1) return 'now'
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  return hours < 48 ? `${hours}h` : `${Math.floor(hours / 24)}d`
}

export function duration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`
  const seconds = ms / 1000
  if (seconds < 10) return `${trim(seconds)}s`
  if (seconds < 60) return `${Math.round(seconds)}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ${Math.round(seconds % 60)}s`
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}

export const plural = (n: number, one: string, many = `${one}s`): string => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`

/** The end of a path is what tells files apart, so shorten from the front. */
export function shortPath(path: string, max = 48): string {
  const home = path.replace(/^\/(Users|home)\/[^/]+/, '~')
  if (home.length <= max) return home
  const parts = home.split('/')
  let out = parts.pop() ?? ''
  while (parts.length && out.length + parts.at(-1)!.length + 3 <= max) out = `${parts.pop()}/${out}`
  return `…/${out}`
}

export const isClean = (git: GitState): boolean => git.changedFiles === 0

/** 'terminal' while the engine's own terminal has the session. */
export type ShownStatus = UnitStatus | 'terminal'

export const STATUS_LABEL: Record<ShownStatus, string> = {
  dormant: 'Asleep',
  starting: 'Starting',
  idle: 'Waiting for orders',
  working: 'Working',
  waiting: 'Stopped until you answer',
  terminal: 'Open in its terminal',
  failed: 'Failed',
}

export const STATUS_SHORT: Record<ShownStatus, string> = {
  dormant: 'Asleep',
  starting: 'Starting',
  idle: 'Idle',
  working: 'Working',
  waiting: 'Needs you',
  terminal: 'In terminal',
  failed: 'Failed',
}

/** A question can outlive the turn that asked it, so an idle unit may still be waiting for you. Standing requests hold nobody up. */
export const statusOf = (unit: Pick<Unit, 'status' | 'requests' | 'inTerminal'>): ShownStatus =>
  unit.inTerminal ? 'terminal' : unit.requests.some((r) => !r.standing) ? 'waiting' : unit.status

export const STANCE_LABEL: Record<Stance, string> = {
  plan: 'Plan only',
  ask: 'Ask first',
  edits: 'Edit freely',
  auto: 'Auto review',
  full: 'Never ask',
}

export const STANCES: readonly Stance[] = ['plan', 'ask', 'edits', 'auto', 'full']

/** Used until the engine list has arrived. */
export const ENGINE_NAME: Record<EngineId, string> = { claude: 'Claude Code', codex: 'Codex', sim: 'Simulator' }

export const LOOP_LABEL: Record<LoopKind, string> = {
  permission: 'Approval',
  question: 'Question',
  plan: 'Plan',
  form: 'Form',
  error: 'Error',
  reply: 'Asked you',
  unfinished: 'Unfinished',
  report: 'Report',
  stalled: 'Gone quiet',
  changes: 'Uncommitted',
}

export const WEIGHT_LABEL: Record<LoopWeight, string> = {
  blocking: 'Stopped until you act',
  attention: 'Needs a look',
  housekeeping: 'Can wait',
}
