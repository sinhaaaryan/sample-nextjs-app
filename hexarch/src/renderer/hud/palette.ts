import { hexKey, hexSpiral } from '@shared/hex'
import type { RealmCommand } from '@shared/commands'
import type { EngineFeatures, RealmSnapshot, Unit } from '@shared/types'
import { excerpt } from '@shared/util'
import {
  answerLoop, ask, closePanel, dispatch, endTurn, focusLoop, nextLoop, openConversation, openDiff, openPanel, pressTurnButton, releaseQueue, selectCity, selectUnit, services, useRealm,
} from '../store'
import { CARRY_ON } from './lib/answers'
import { STANCE_LABEL, STANCES } from './lib/format'
import { loopHeadline, openLoops, standingRequest } from './lib/loops'
import { holdOf } from './lib/queue'
import type { IconName } from './ui/Icon'
import { askAction, askDisband, askRename, askSwap } from './unitActions'

export interface PaletteEntry {
  id: string
  label: string
  /** Extra words to match, and shown beside the label. */
  hint?: string
  icon: IconName
  keys?: string
  /** Commands this entry can lead to. A test checks that none is out of reach. */
  covers?: RealmCommand['type'][]
  run(): void
}

export interface PaletteContext {
  snapshot: RealmSnapshot
  selectedUnitId?: string
  selectedCityId?: string
  focusedLoopId?: string
  features?: EngineFeatures
}

const send = (command: RealmCommand) => void dispatch(command)

/** Everything the app can do. What concerns the selection comes first. */
export function paletteEntries(ctx: PaletteContext): PaletteEntry[] {
  const { snapshot, features } = ctx
  const unit = snapshot.units.find((u) => u.id === ctx.selectedUnitId)
  const city = snapshot.cities.find((c) => c.id === (unit?.cityId ?? ctx.selectedCityId)) ?? (snapshot.cities.length === 1 ? snapshot.cities[0] : undefined)
  const loop = snapshot.loops.find((l) => l.id === ctx.focusedLoopId)
  const open = openLoops(snapshot.loops)
  const entries: PaletteEntry[] = []
  const add = (...e: PaletteEntry[]) => entries.push(...e)

  if (loop) {
    add(
      { id: 'loop.snooze', label: 'Snooze this loop', hint: '10 minutes, 1 hour or next turn', icon: 'clock', keys: 'S', covers: ['loop.snooze'], run: () => useRealm.setState({ snoozing: true }) },
    )
    if (!loop.requestId || standingRequest(loop, snapshot.units)) add({ id: 'loop.close', label: 'Close this loop', hint: loopHeadline(loop, snapshot), icon: 'check', covers: ['loop.close'], run: () => void answerLoop(loop, [{ type: 'loop.close', loopId: loop.id }]) })
  }

  add(
    { id: 'next', label: 'Next loop', hint: 'whatever needs you most', icon: 'right', keys: 'N', covers: ['unit.respond'], run: () => nextLoop() },
    { id: 'previous', label: 'Previous loop', icon: 'right', keys: '⇧N', run: () => nextLoop(-1) },
  )

  if (unit) add(...unitEntries(unit, snapshot, features))
  if (city) add(...cityEntries(city, snapshot, unit))

  add(
    { id: 'new-unit', label: 'New unit', hint: 'one agent or a squad', icon: 'plus', keys: 'U', covers: ['unit.spawn'], run: () => openPanel({ kind: 'new-unit', cityId: city?.id }) },
    { id: 'found', label: 'Found a city', hint: 'add a project folder', icon: 'city', covers: ['city.found'], run: () => openPanel({ kind: 'found-city' }) },
    { id: 'end', label: 'End turn', icon: 'goal', keys: '⇧↵', covers: ['turn.end'], run: endTurn },
    { id: 'press', label: 'Do the next thing', hint: 'press the turn button', icon: 'spark', keys: '↵', run: pressTurnButton },
    { id: 'overview', label: 'Overview of all units', icon: 'list', keys: 'F', covers: ['unit.order'], run: () => openPanel({ kind: 'overview' }) },
    { id: 'ledger', label: 'Ledger of turns and closed loops', icon: 'book', keys: 'L', run: () => openPanel({ kind: 'ledger' }) },
    { id: 'settings', label: 'Settings', hint: 'engines, voice, notifications', icon: 'settings', keys: ',', covers: ['settings.update'], run: () => openPanel({ kind: 'settings' }) },
    { id: 'probe', label: 'Check the engines again', hint: 'Claude Code, Codex', icon: 'refresh', covers: ['engines.probe'], run: () => send({ type: 'engines.probe' }) },
    { id: 'shortcuts', label: 'Keyboard shortcuts', icon: 'question', keys: '?', run: () => openPanel({ kind: 'shortcuts' }) },
    { id: 'frame', label: 'Show the whole map', icon: 'wide', keys: '0', run: () => services.world?.frameAll() },
    { id: 'close', label: 'Close panel', icon: 'close', keys: 'Esc', run: closePanel },
  )

  for (const l of open) add({ id: `go:${l.id}`, label: loopHeadline(l, snapshot), hint: excerpt(l.title, 60), icon: l.kind, run: () => focusLoop(l) })
  for (const l of snapshot.loops) {
    if (l.state === 'snoozed') add({ id: `wake:${l.id}`, label: `Wake: ${loopHeadline(l, snapshot)}`, icon: 'clock', covers: ['loop.wake'], run: () => send({ type: 'loop.wake', loopId: l.id }) })
  }
  for (const u of snapshot.units) add({ id: `unit:${u.id}`, label: `Go to ${u.name}`, hint: excerpt(u.objective, 50), icon: 'account', run: () => selectUnit(u.id, { fly: true }) })
  for (const c of snapshot.cities) add({ id: `city:${c.id}`, label: `Open ${c.name}`, hint: 'city', icon: 'city', run: () => selectCity(c.id, { open: true, fly: true }) })
  return entries
}

function unitEntries(unit: Unit, snapshot: RealmSnapshot, features?: EngineFeatures): PaletteEntry[] {
  const n = unit.name
  const running = unit.status === 'working' || unit.status === 'waiting'
  const out: PaletteEntry[] = [
    { id: 'u.talk', label: `Talk to ${n}`, hint: 'open the conversation', icon: 'chat', keys: 'C', run: () => openConversation(unit.id) },
    { id: 'u.diff', label: `${n}: see changes`, icon: 'diff', run: () => openDiff(unit.id) },
    { id: 'u.term', label: `${n}: open terminal`, icon: 'shell', run: () => openPanel({ kind: 'terminal', unitId: unit.id, mode: 'engine' }) },
    { id: 'u.shell', label: `${n}: open a shell`, hint: 'in its directory', icon: 'command', run: () => openPanel({ kind: 'terminal', unitId: unit.id, mode: 'shell' }) },
    { id: 'u.reveal', label: `${n}: show its folder`, icon: 'folder', run: () => void window.hexarch.revealPath(unit.cwd) },
  ]
  if (running) out.unshift({ id: 'u.stop', label: `Interrupt ${n}`, icon: 'stop', covers: ['unit.interrupt'], run: () => send({ type: 'unit.interrupt', unitId: unit.id }) })
  else out.push({ id: 'u.go', label: `Tell ${n} to carry on`, icon: 'send', covers: ['unit.order'], run: () => send({ type: 'unit.order', unitId: unit.id, text: CARRY_ON, via: 'text' }) })
  if (holdOf(unit, snapshot.loops)?.free) out.push({ id: 'u.release', label: `${n}: send the queued orders`, hint: excerpt(unit.queue[0]!.text, 50), icon: 'send', covers: ['unit.order'], run: () => void releaseQueue(unit) })
  // Its engine is out of reach while its own terminal has the session.
  for (const e of unit.inTerminal ? [] : snapshot.engines) {
    if (e.id !== unit.engine && e.installed && (snapshot.demo || e.id !== 'sim')) out.push({ id: `u.swap.${e.id}`, label: `Hand ${n} to ${e.name}`, hint: 'swap engine', icon: 'swap', covers: ['unit.swap'], run: () => askSwap(unit, e.id) })
  }
  for (const m of features?.models ?? []) {
    if (m.id !== unit.config.model) out.push({ id: `u.model.${m.id}`, label: `${n}: use ${m.name}`, hint: 'model', icon: 'gauge', covers: ['unit.configure'], run: () => send({ type: 'unit.configure', unitId: unit.id, patch: { model: m.id } }) })
  }
  const model = features?.models.find((m) => (unit.config.model ? m.id === unit.config.model : m.isDefault))
  for (const effort of model?.efforts ?? []) {
    if (effort !== unit.config.effort) out.push({ id: `u.effort.${effort}`, label: `${n}: effort ${effort}`, icon: 'gauge', covers: ['unit.configure'], run: () => send({ type: 'unit.configure', unitId: unit.id, patch: { effort } }) })
  }
  for (const stance of STANCES) {
    const option = features?.stances.find((s) => s.id === stance)
    if (stance === unit.config.stance || option?.available === false) continue
    out.push({ id: `u.stance.${stance}`, label: `${n}: ${STANCE_LABEL[stance].toLowerCase()}`, hint: 'stance', icon: 'permission', covers: ['unit.configure'], run: () => send({ type: 'unit.configure', unitId: unit.id, patch: { stance } }) })
  }
  for (const a of (!unit.inTerminal && features?.actions) || []) out.push({ id: `u.act.${a.id}`, label: `${n}: ${a.label}`, hint: a.description, icon: a.icon, covers: ['unit.act'], run: () => askAction(unit, a) })
  for (const q of unit.queue) out.push({ id: `u.unqueue.${q.id}`, label: `${n}: drop queued order`, hint: excerpt(q.text, 50), icon: 'close', covers: ['unit.unqueue'], run: () => send({ type: 'unit.unqueue', unitId: unit.id, orderId: q.id }) })
  out.push(
    { id: 'u.rename', label: `Rename ${n}`, icon: 'rename', covers: ['unit.rename'], run: () => askRename(unit) },
    { id: 'u.move', label: `Move ${n} next to a city`, hint: 'or right-click the map', icon: 'goal', covers: ['unit.move'], run: () => askMove(unit, snapshot) },
    { id: 'u.disband', label: `Disband ${n}`, icon: 'disband', covers: ['unit.disband'], run: () => askDisband([unit]) },
  )
  return out
}

function cityEntries(city: RealmSnapshot['cities'][number], snapshot: RealmSnapshot, unit?: Unit): PaletteEntry[] {
  const n = city.name
  const out: PaletteEntry[] = [
    { id: 'c.open', label: `${n}: city screen`, icon: 'city', run: () => selectCity(city.id, { open: true }) },
    { id: 'c.backlog', label: `${n}: add to backlog`, icon: 'plus', covers: ['backlog.add'], run: () => askBacklog(city.id, n) },
    { id: 'c.adopt', label: `${n}: adopt a past session`, hint: 'Claude Code and Codex sessions on disk', icon: 'archive', covers: ['unit.spawn'], run: () => selectCity(city.id, { open: true }) },
    { id: 'c.refresh', label: `${n}: refresh git state`, icon: 'refresh', covers: ['city.refresh'], run: () => send({ type: 'city.refresh', cityId: city.id }) },
    { id: 'c.rename', label: `Rename ${n}`, hint: 'city', icon: 'rename', covers: ['city.rename'], run: () => askRenameCity(city.id, n) },
    { id: 'c.remove', label: `Remove ${n} from the map`, icon: 'disband', covers: ['city.remove'], run: () => askRemoveCity(city.id, n, snapshot.units.filter((u) => u.cityId === city.id).length) },
  ]
  if (city.git && city.git.changedFiles > 0) {
    out.push({ id: 'c.commit', label: `${n}: commit changes`, icon: 'changes', covers: ['city.commit'], run: () => askCommit(city.id, n, unit?.worktree ? unit : undefined) })
  }
  for (const order of city.backlog) {
    if (unit) out.push({ id: `c.assign.${order.id}`, label: `Give ${unit.name}: ${excerpt(order.text, 40)}`, hint: 'from the backlog', icon: 'send', covers: ['backlog.assign'], run: () => send({ type: 'backlog.assign', cityId: city.id, orderId: order.id, unitId: unit.id }) })
    out.push({ id: `c.drop.${order.id}`, label: `Drop from backlog: ${excerpt(order.text, 40)}`, icon: 'close', covers: ['backlog.remove'], run: () => send({ type: 'backlog.remove', cityId: city.id, orderId: order.id }) })
  }
  return out
}

function askMove(unit: Unit, snapshot: RealmSnapshot): void {
  ask({
    title: `Move ${unit.name}`,
    body: 'Only its place on the map changes, not its project.',
    fields: [{ name: 'city', type: 'select', label: 'Next to', required: true, initial: unit.cityId, options: snapshot.cities.map((c) => ({ value: c.id, label: c.name })) }],
    confirm: 'Move',
    onConfirm: ({ city: id }) => {
      const near = snapshot.cities.find((c) => c.id === id)
      const taken = new Set([...snapshot.cities, ...snapshot.units].map((x) => hexKey(x.hex)))
      const hex = near && [...hexSpiral(near.hex, 12)].find((h) => !taken.has(hexKey(h)))
      if (hex) send({ type: 'unit.move', unitId: unit.id, hex })
    },
  })
}

export function askBacklog(cityId: string, name: string): void {
  ask({
    title: `Add to the backlog of ${name}`,
    body: 'A free unit takes it when the turn ends.',
    fields: [{ name: 'text', type: 'longtext', label: 'Order', required: true }],
    confirm: 'Add to backlog',
    onConfirm: ({ text }) => send({ type: 'backlog.add', cityId, text: String(text).trim() }),
  })
}

export function askRenameCity(cityId: string, name: string): void {
  ask({
    title: `Rename ${name}`,
    body: 'The folder keeps its name.',
    fields: [{ name: 'name', type: 'text', label: 'Name', required: true, initial: name }],
    confirm: 'Rename',
    onConfirm: (v) => send({ type: 'city.rename', cityId, name: String(v.name).trim().slice(0, 80) }),
  })
}

export function askRemoveCity(cityId: string, name: string, units: number): void {
  ask({
    title: `Remove ${name} from the map?`,
    body: `${units ? `Its ${units === 1 ? 'unit is' : `${units} units are`} disbanded. ` : ''}The project's own files stay as they are, and so do worktrees with work in them.`,
    confirm: 'Remove from map',
    danger: true,
    onConfirm: () => send({ type: 'city.remove', cityId }),
  })
}

export function askCommit(cityId: string, name: string, unit?: Unit): void {
  ask({
    title: unit ? `Commit ${unit.name}’s worktree` : `Commit all changes in ${name}`,
    fields: [{ name: 'message', type: 'longtext', label: 'Commit message', required: true, initial: unit?.objective }],
    confirm: 'Commit',
    onConfirm: ({ message }) => send({ type: 'city.commit', cityId, unitId: unit?.id, message: String(message).trim() }),
  })
}
