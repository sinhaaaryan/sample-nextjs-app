import type { Loop, TranscriptItem, Unit } from '@shared/types'

export interface Hold {
  why: string
  /** They go out as soon as the user says so. Otherwise something else has to happen first. */
  free: boolean
  /** The request that has to be answered first. */
  requestId?: string
}

/** Why queued orders are not on their way, or undefined when they simply wait for the turn to end. */
export function holdOf(unit: Unit, loops: readonly Loop[], items: readonly TranscriptItem[] = []): Hold | undefined {
  if (unit.queue.length === 0) return undefined
  if (unit.inTerminal) return { why: 'Waiting until its terminal is closed.', free: false }
  if (unit.status === 'starting' || unit.status === 'working') return undefined
  // Any other request stops the turn midway, and orders wait for its end as usual.
  const request = unit.requests[0]
  if (request && !request.standing) return undefined
  if (request) return { why: request.kind === 'plan' ? 'On hold until you have dealt with its plan.' : 'On hold until you have answered it.', free: false, requestId: request.id }
  const has = (kind: Loop['kind']) => loops.some((l) => l.unitId === unit.id && l.kind === kind && l.state !== 'closed')
  if (has('error') || unit.status === 'failed' || unit.error) return { why: 'On hold because it hit an error.', free: true }
  if (has('reply')) return { why: 'On hold because it asked you something. Your reply would go first.', free: true }
  if (has('unfinished')) return { why: 'On hold because it stopped early.', free: true }
  const end = items.findLast((i) => i.type === 'turn-end')
  return { why: end?.type === 'turn-end' && end.outcome === 'interrupted' ? 'On hold because it was interrupted.' : 'On hold until you send them on.', free: true }
}
