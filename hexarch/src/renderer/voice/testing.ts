import type { City, Loop, PendingRequest, RealmSnapshot, Unit } from '@shared/types'

/** Snapshots for the tests in this directory. */

export function unit(name: string, cityId = 'web', patch: Partial<Unit> = {}): Unit {
  return {
    id: name.toLowerCase(), name, engine: 'claude', cityId, hex: { q: 0, r: 0 }, status: 'idle', activity: '', objective: '',
    config: { stance: 'ask' }, tenures: [], cwd: `/code/${cityId}`, usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0 },
    todos: [], escorts: [], queue: [], requests: [], createdAt: 0, lastActivityAt: 0, ...patch,
  }
}

export function city(name: string, patch: Partial<City> = {}): City {
  return {
    id: name, name, path: `/code/${name}`, hex: { q: 0, r: 0 }, color: 0, backlog: [], foundedAt: 0,
    git: { branch: 'main', ahead: 0, behind: 0, changedFiles: 3, insertions: 1, deletions: 1 }, ...patch,
  }
}

export function loop(kind: Loop['kind'], unitId: string | undefined, patch: Partial<Loop> = {}): Loop {
  const id = `${kind}-${unitId}`
  return {
    id, key: id, kind, cityId: 'web', unitId, title: `${kind} of ${unitId}`, detail: 'Details.', openedAt: 0, openedTurn: 7, state: 'open',
    weight: ['permission', 'question', 'plan', 'form'].includes(kind) ? 'blocking' : kind === 'changes' ? 'housekeeping' : 'attention',
    ...patch,
  }
}

export const permission = (id = 'p1'): PendingRequest => ({
  id, kind: 'permission', createdAt: 0, title: 'Run npm test', tool: { name: 'Bash', kind: 'command', command: 'npm test' },
  options: [{ id: 'always', label: 'Always allow npm test', role: 'allow-always' }, { id: 'once', label: 'Allow once', role: 'allow' }, { id: 'no', label: 'Deny', role: 'deny' }],
})

export const plan = (): PendingRequest => ({
  id: 'plan1', kind: 'plan', createdAt: 0, title: 'Approve the plan', plan: '1. Do it',
  options: [
    { id: 'approve-edits', label: 'Approve, edit freely', role: 'allow' },
    { id: 'approve-ask', label: 'Approve, ask first', role: 'allow' },
    { id: 'keep', label: 'Keep planning', role: 'deny' },
  ],
})

export const question = (labels: string[], patch: { multiSelect?: boolean; allowText?: boolean; secret?: boolean } = {}): PendingRequest => ({
  id: 'q', kind: 'question', createdAt: 0, title: 'Which database?',
  questions: [{ id: 'q1', text: 'Which database?', multiSelect: false, allowText: true, options: labels.map((label) => ({ label })), ...patch }],
})

export function realm(patch: Partial<RealmSnapshot> = {}): RealmSnapshot {
  return {
    seed: 1,
    turn: { number: 7, startedAt: 0, loopsOpened: 0, loopsClosed: 0, ordersGiven: 0, tokens: 0, costUsd: 1.5, carriedOver: 0 },
    cities: [city('web'), city('api-server'), city('sample-nextjs-app')],
    units: [
      unit('Ada', 'web', { status: 'working', objective: 'Fix the header', activity: 'Running npm test' }),
      unit('Kepler', 'api-server', { status: 'working' }),
      unit('Turing', 'api-server', { engine: 'codex' }),
      unit('Euler', 'web'),
      unit('Curie', 'sample-nextjs-app'),
      unit('Dijkstra', 'web'),
      unit('Noether', 'api-server'),
    ],
    loops: [],
    engines: [],
    settings: {
      defaultEngine: 'claude', defaultStance: 'ask', stallMinutes: 5, notifications: true,
      voice: { speakLoops: false, rate: 1, model: 'test/model', readBackMs: 1500 },
    },
    totals: { tokens: 1_250_000, costUsd: 12.345, loopsClosed: 0, ordersGiven: 0 },
    demo: false,
    ...patch,
  }
}

/** The realm with `requests` pending for Ada, and a loop for the first of them. */
export function asking(request: PendingRequest, ...more: PendingRequest[]): RealmSnapshot {
  const snapshot = realm()
  snapshot.units = snapshot.units.map((u) => (u.id === 'ada' ? { ...u, status: 'waiting', requests: [request, ...more] } : u))
  snapshot.loops = [loop(request.kind, 'ada', { id: 'asked', requestId: request.id, title: request.title })]
  return snapshot
}
