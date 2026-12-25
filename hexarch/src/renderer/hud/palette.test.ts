import { realmCommandSchema } from '@shared/commands'
import type { EngineFeatures, EngineStatus } from '@shared/types'
import { expect, it } from 'vitest'
import { aCity, aLoop, aRealm, aUnit } from './lib/fixtures'
import { paletteEntries } from './palette'

const order = { id: 'q', text: 'later', createdAt: 0 }
const snapshot = aRealm({
  cities: [aCity('web', { backlog: [order], git: { branch: 'main', changedFiles: 2 } as never })],
  units: [aUnit('ada', { status: 'working', queue: [order] }), aUnit('bohr')],
  loops: [aLoop('1', 'report', 'ada'), aLoop('2', 'report', 'bohr', { state: 'snoozed' })],
  engines: ['claude', 'codex'].map((id) => ({ id, name: id, installed: true, signedIn: true }) as EngineStatus),
})
const features = {
  models: [{ id: 'opus', name: 'Opus' }], stances: [], commands: [], mcp: [], actions: [{ id: 'compact', label: 'Compact', description: '', icon: 'compact' }],
} as unknown as EngineFeatures
const entries = paletteEntries({ snapshot, selectedUnitId: 'ada', focusedLoopId: '1', features })

it('reaches every command the realm knows', () => {
  const reached = new Set(entries.flatMap((e) => e.covers ?? []))
  const all = realmCommandSchema.options.map((o) => o.shape.type.value)
  expect(all.filter((type) => !reached.has(type))).toEqual([])
})
it('offers to send on orders that are held, and leaves the engine alone while its terminal is open', () => {
  const ids = (over: object) => {
    const units = [aUnit('ada', { queue: [order], ...over })]
    return paletteEntries({ snapshot: { ...snapshot, units }, selectedUnitId: 'ada', features }).map((e) => e.id)
  }
  expect(ids({})).toEqual(expect.arrayContaining(['u.release', 'u.act.compact', 'u.swap.codex']))
  const open = ids({ inTerminal: true, status: 'dormant' })
  for (const id of ['u.release', 'u.act.compact', 'u.swap.codex']) expect(open).not.toContain(id)
})
it('has no two entries with the same id', () => expect(new Set(entries.map((e) => e.id)).size).toBe(entries.length))
it('does not offer to close a loop whose agent is waiting for an answer', () => {
  const asked = { ...snapshot, loops: [aLoop('1', 'permission', 'ada', { requestId: 'r' })] }
  expect(paletteEntries({ snapshot: asked, selectedUnitId: 'ada', focusedLoopId: '1' }).some((e) => e.id === 'loop.close')).toBe(false)
})
