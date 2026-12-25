import type { ActionDescriptor, EngineId, Unit } from '@shared/types'
import { ask, dispatch, ensureTranscript, runAction, useRealm } from '../store'
import { plural } from './lib/format'

/** Things one can do to a unit that take a question first. Shared by its panel, the city screen and the palette. */

export function askAction(unit: Unit, action: ActionDescriptor): void {
  const run = (args: Record<string, string | boolean>) => {
    // Optional fields left empty are not sent at all.
    const given = Object.fromEntries(Object.entries(args).filter(([, v]) => v !== ''))
    void runAction(unit.id, action.id, action.label, given)
  }
  if (!action.args?.length && !action.danger) return run({})
  if (action.args?.some((a) => a.type === 'checkpoint')) ensureTranscript(unit.id)
  ask({
    title: `${action.label}: ${unit.name}`,
    body: action.description,
    fields: action.args,
    unitId: unit.id,
    confirm: action.label,
    danger: action.danger,
    onConfirm: run,
  })
}

export function askSwap(unit: Unit, engine: EngineId): void {
  const target = useRealm.getState().snapshot?.engines.find((e) => e.id === engine)
  if (!target) return
  const busy = unit.status === 'working' || unit.status === 'waiting'
  ask({
    title: `Hand ${unit.name} to ${target.name}?`,
    body: `${unit.name} keeps its name, place, conversation and files. ${target.name} starts from a summary of the work so far.${busy ? ' What it is doing now is interrupted.' : ''}`,
    fields: [{ name: 'carryOn', type: 'boolean', label: 'Carry on working right away', help: 'Otherwise it waits for your next order.', initial: busy || unit.status === 'failed' }],
    confirm: `Hand over to ${target.name}`,
    onConfirm: ({ carryOn }) => void dispatch({ type: 'unit.swap', unitId: unit.id, engine, carryOn: carryOn === true }),
  })
}

export const askRename = (unit: Unit): void =>
  ask({
    title: `Rename ${unit.name}`,
    fields: [{ name: 'name', type: 'text', label: 'Name', required: true, initial: unit.name }],
    confirm: 'Rename',
    onConfirm: ({ name }) => void dispatch({ type: 'unit.rename', unitId: unit.id, name: String(name).trim().slice(0, 40) }),
  })

export const askDisband = (units: Unit[]): void =>
  ask({
    title: units.length === 1 ? `Disband ${units[0]!.name}?` : `Disband ${plural(units.length, 'unit')}?`,
    body: 'They leave the map and stop working. Conversations stay on disk and can be taken up again from the city screen. Worktrees are kept when they hold uncommitted changes, unmerged commits or ignored files such as .env.',
    confirm: 'Disband',
    danger: true,
    onConfirm: () => { for (const u of units) void dispatch({ type: 'unit.disband', unitId: u.id }) },
  })
