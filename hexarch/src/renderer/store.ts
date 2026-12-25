import type { CommandOf, CommandResult, RealmCommand, RealmEvent } from '@shared/commands'
import type { ActionArg, Hex, ImageInput, Loop, RealmSnapshot, TranscriptOp, Unit } from '@shared/types'
import type { ReactNode } from 'react'
import { create } from 'zustand'
import { afterAnswer, loopHeadline, needing, openLoops, seenLongEnough, settles, standingRequest, stepLoop, turnButton } from './hud/lib/loops'
import { reuse } from './hud/lib/reuse'
import { backLevel } from './hud/lib/shortcuts'
import { applyOps, fromItems, type Transcript } from './hud/lib/transcript'
import type { Intent, UiAction, VoiceController } from './voice/types'
import type { WorldHandle } from './world/types'

export type Panel =
  | { kind: 'city'; cityId: string }
  | { kind: 'overview' }
  | { kind: 'ledger' }
  | { kind: 'settings' }
  | { kind: 'shortcuts' }
  | { kind: 'new-unit'; cityId?: string; hex?: Hex }
  | { kind: 'found-city'; hex?: Hex }
  | { kind: 'terminal'; unitId: string; mode: 'engine' | 'shell' }
  | { kind: 'diff'; cityId: string; unitId?: string; commit?: boolean }
  | { kind: 'output'; title: string; markdown: string }

export interface DialogField extends ActionArg {
  initial?: string | boolean
  help?: string
}

/** A question the app itself asks. With fields it is a small form. */
export interface Dialog {
  title: string
  body?: ReactNode
  fields?: DialogField[]
  /** For 'checkpoint' fields. */
  unitId?: string
  confirm: string
  danger?: boolean
  onConfirm(values: Record<string, string | boolean>): void
}

export interface Toast {
  id: number
  level: 'info' | 'error' | 'done'
  text: string
  unitId?: string
}

export interface FocusedLoop {
  /** A copy, so the card stays readable if the loop closes while an answer is being typed. */
  loop: Loop
  /** When the card was first on screen, in `performance.now()` time. Undefined until then. */
  shownAt?: number
  gone: boolean
}

export interface GroundMenu {
  hex: Hex
  x: number
  y: number
}

export interface RealmState {
  snapshot: RealmSnapshot | null
  loadError: string | null
  transcripts: Record<string, Transcript>
  transcriptErrors: Record<string, string>
  /** Counts up when a unit's engine announces different features. */
  featuresVersion: Record<string, number>

  selectedUnitId?: string
  selectedCityId?: string
  focused: FocusedLoop | null
  /** Loops stepped past in this walk. */
  passed: ReadonlySet<string>
  /** Loops answered but not yet gone from the snapshot, with when. */
  handled: ReadonlyMap<string, number>
  /** The last loop has just been closed. */
  allClear: boolean
  snoozing: boolean
  committing: boolean

  panel: Panel | null
  dialog: Dialog | null
  groundMenu: GroundMenu | null
  dock: boolean
  dockWide: boolean
  /** The command bar addresses the app, after Cmd+K. */
  realmMode: boolean
  drafts: Record<string, string>
  attachments: Record<string, ImageInput[]>
  whenBusy: 'steer' | 'queue'
  answer: string | null
  toasts: Toast[]
  /** The turn that has just begun, while its banner shows. */
  banner: number | null
}

export const useRealm = create<RealmState>()(() => ({
  snapshot: null,
  loadError: null,
  transcripts: {},
  transcriptErrors: {},
  featuresVersion: {},
  focused: null,
  passed: new Set<string>(),
  handled: new Map<string, number>(),
  allClear: false,
  snoozing: false,
  committing: false,
  panel: null,
  dialog: null,
  groundMenu: null,
  dock: false,
  dockWide: false,
  realmMode: false,
  drafts: {},
  attachments: {},
  whenBusy: 'steer',
  answer: null,
  toasts: [],
  banner: null,
}))

const set = useRealm.setState
const get = useRealm.getState

/** Things with methods rather than state. */
export const services: { world: WorldHandle | null; voice: VoiceController | null } = { world: null, voice: null }

/** A loop that is still open this long after its answer was accepted goes back on the stack. */
const HANDLED_MS = 8000

/* ------------------------------------------------------------ incoming */

export function connect(): () => void {
  const api = window.hexarch
  const offEvent = api.onEvent(receive)
  const offFocus = api.onFocusRequest((target) => {
    const loop = get().snapshot?.loops.find((l) => l.id === target.loopId)
    if (loop) focusLoop(loop)
    else if (target.unitId) selectUnit(target.unitId, { fly: true })
  })
  const offMenu = api.onMenu((item) => {
    set({ dialog: null })
    if (item === 'next-loop') nextLoop()
    else if (item === 'end-turn') endTurn()
    else if (item === 'palette') openPalette()
    else openPanel({ kind: item })
  })
  api.snapshot().then(applySnapshot, (e: unknown) => set({ loadError: message(e) }))
  return () => {
    offEvent()
    offFocus()
    offMenu()
  }
}

function receive(event: RealmEvent): void {
  switch (event.type) {
    case 'snapshot': return applySnapshot(event.snapshot)
    case 'transcript': return queueOps(event.unitId, event.ops)
    case 'toast': return toast(event.level, event.text, event.unitId)
    case 'features-changed': {
      const { featuresVersion } = get()
      return set({ featuresVersion: { ...featuresVersion, [event.unitId]: (featuresVersion[event.unitId] ?? 0) + 1 } })
    }
    // The snapshot that comes with it puts the loop on the stack; notifications are up to main.
    case 'loop-opened': return
  }
}

function applySnapshot(incoming: RealmSnapshot): void {
  const state = get()
  const snapshot = reuse(state.snapshot, incoming)
  const open = new Set(snapshot.loops.filter((l) => l.state === 'open').map((l) => l.id))
  const now = Date.now()
  const handled = new Map([...state.handled].filter(([id, at]) => open.has(id) && now - at < HANDLED_MS))
  const patch: Partial<RealmState> = { snapshot, handled: handled.size === state.handled.size ? state.handled : handled }

  if (!snapshot.units.some((u) => u.id === state.selectedUnitId)) patch.selectedUnitId = undefined
  if (!snapshot.cities.some((c) => c.id === state.selectedCityId)) patch.selectedCityId = undefined
  if (openLoops(snapshot.loops, new Set(handled.keys())).some((l) => l.weight !== 'housekeeping')) patch.allClear = false
  if (state.panel && !panelStillValid(state.panel, snapshot)) patch.panel = null
  set(patch)

  const focused = get().focused
  if (!focused) return
  const current = snapshot.loops.find((l) => l.id === focused.loop.id && l.state === 'open')
  if (current) {
    if (current !== focused.loop) set({ focused: { ...focused, loop: current, gone: false } })
  } else if (!focused.gone) {
    // Do not pull away a card, or a panel opened from it, that is being used.
    const { drafts, panel, dialog } = get()
    if (panel || dialog || drafts[loopDraft(focused.loop)]?.trim()) set({ focused: { ...focused, gone: true } })
    else moveOn(focused.loop)
  }
}

function panelStillValid(panel: Panel, snapshot: RealmSnapshot): boolean {
  if (panel.kind === 'city') return snapshot.cities.some((c) => c.id === panel.cityId)
  if (panel.kind === 'terminal') return snapshot.units.some((u) => u.id === panel.unitId)
  return true
}

/* ---------------------------------------------------------- transcripts */

const loading = new Set<string>()
const recent: string[] = []
const KEEP_TRANSCRIPTS = 8

/** Loads a unit's transcript once and keeps it current from then on. */
export function ensureTranscript(unitId: string): void {
  const at = recent.indexOf(unitId)
  if (at !== -1) recent.splice(at, 1)
  recent.push(unitId)
  if (get().transcripts[unitId] || loading.has(unitId)) return
  loading.add(unitId)
  window.hexarch.query('transcript', { unitId }).then(
    (items) => {
      loading.delete(unitId)
      const keep = new Set(recent.slice(-KEEP_TRANSCRIPTS))
      const transcripts = Object.fromEntries(Object.entries(get().transcripts).filter(([id]) => keep.has(id)))
      const { [unitId]: _, ...transcriptErrors } = get().transcriptErrors
      set({ transcripts: { ...transcripts, [unitId]: fromItems(items) }, transcriptErrors })
    },
    (e: unknown) => {
      loading.delete(unitId)
      set({ transcriptErrors: { ...get().transcriptErrors, [unitId]: message(e) } })
    },
  )
}

const pendingOps = new Map<string, TranscriptOp[]>()
let flushTimer: ReturnType<typeof setTimeout> | undefined

/** Streaming sends an event per token; applying them in batches keeps the frame rate up. */
function queueOps(unitId: string, ops: TranscriptOp[]): void {
  // Before the first load there is nothing to apply to, and the load will contain these.
  if (!get().transcripts[unitId]) return
  const pending = pendingOps.get(unitId)
  if (pending) pending.push(...ops)
  else pendingOps.set(unitId, [...ops])
  flushTimer ??= setTimeout(flushOps, 40)
}

function flushOps(): void {
  flushTimer = undefined
  const transcripts = { ...get().transcripts }
  for (const [unitId, ops] of pendingOps) {
    const transcript = transcripts[unitId]
    if (transcript) transcripts[unitId] = applyOps(transcript, ops)
  }
  pendingOps.clear()
  set({ transcripts })
}

/* ------------------------------------------------------------ outgoing */

export const TRUST_NOTICE =
  'Only add folders you trust: agents working here run the project’s own settings, hooks and MCP servers without asking you again.'

/** Adds a project the user has just agreed to trust. The notice must have been on screen before this. */
export async function addTrustedProject(command: CommandOf<'city.found'>): Promise<boolean> {
  const result = await dispatch(command)
  if (!result.ok) return false
  closePanel()
  if (result.data.cityId) selectCity(result.data.cityId, { open: true, fly: true })
  return true
}

/** For ways of founding a city that have no screen of their own to show the notice on. */
export function askTrust(command: CommandOf<'city.found'>): void {
  ask({
    title: 'Trust this project?',
    body: `${command.path}\n\n${TRUST_NOTICE}`,
    confirm: 'Trust and add project',
    onConfirm: () => void addTrustedProject(command),
  })
}

export async function dispatch(command: RealmCommand): Promise<CommandResult> {
  let result: CommandResult
  try {
    result = await window.hexarch.dispatch(command)
  } catch (e) {
    result = { ok: false, error: message(e) }
  }
  if (!result.ok) toast('error', result.error)
  return result
}

/** Sends in order and stops at the first failure. */
export async function dispatchAll(commands: readonly RealmCommand[]): Promise<boolean> {
  for (const command of commands) if (!(await dispatch(command)).ok) return false
  return true
}

/** Runs one of the engine's own actions and shows what it returned. */
export async function runAction(unitId: string, actionId: string, label: string, args: Record<string, string | boolean>): Promise<void> {
  const result = await dispatch({ type: 'unit.act', unitId, actionId, args })
  if (!result.ok) return
  const { action, unitId: newUnit } = result.data
  if (action?.markdown) openPanel({ kind: 'output', title: label, markdown: action.markdown })
  toast('done', action?.message ?? `${label}: done`, newUnit ?? unitId)
}

export const message = (e: unknown): string =>
  // Electron wraps errors from main in its own words.
  (e instanceof Error ? e.message : String(e)).replace(/^Error invoking remote method '[^']*': (?:\w*Error: )?/, '')

/* ---------------------------------------------------------- the walk */

export const currentLoops = (state: Pick<RealmState, 'snapshot' | 'handled'>): Loop[] =>
  openLoops(state.snapshot?.loops ?? [], new Set(state.handled.keys()))

export const loopDraft = (loop: Loop): string => `loop:${loop.id}`
export const commitDraft = (loop: Loop): string => `commit:${loop.id}`

export function focusLoop(loop: Loop): void {
  set({
    focused: { loop, gone: false },
    selectedUnitId: loop.unitId,
    selectedCityId: loop.unitId ? undefined : loop.cityId,
    allClear: false,
    snoozing: false,
    committing: false,
    panel: null,
    realmMode: false,
    groundMenu: null,
    answer: null,
  })
  if (loop.unitId) ensureTranscript(loop.unitId)
  const { snapshot } = get()
  if (snapshot?.settings.voice.speakLoops) services.voice?.speak(`${loopHeadline(loop, snapshot)}. ${loop.detail}`)
}

export function nextLoop(step: 1 | -1 = 1): void {
  const state = get()
  const order = currentLoops(state)
  const current = state.focused?.loop
  const next = stepLoop(order, current?.id, step)
  if (!next) return void set({ allClear: true, focused: null, panel: null })
  if (current && step === 1) set({ passed: new Set(state.passed).add(current.id) })
  focusLoop(next)
}

function moveOn(from: Loop): void {
  const state = get()
  const next = afterAnswer(currentLoops(state), from, state.passed)
  if (next) return focusLoop(next)
  set({ focused: null, snoozing: false, committing: false, allClear: needing(currentLoops(state)).length === 0, passed: new Set() })
}

/** Answers the focused loop and shows the next one at once; comes back if it did not go through. */
export async function answerLoop(loop: Loop, commands: readonly RealmCommand[]): Promise<boolean> {
  const { [loopDraft(loop)]: draft, ...drafts } = get().drafts
  set({ handled: new Map(get().handled).set(loop.id, Date.now()), drafts })
  if (get().focused?.loop.id === loop.id) moveOn(loop)
  if (await dispatchAll(commands)) return true
  const handled = new Map(get().handled)
  handled.delete(loop.id)
  set({ handled, drafts: draft ? { ...get().drafts, [loopDraft(loop)]: draft } : get().drafts })
  focusLoop(loop)
  return false
}

/** Commits what the card showed. When that is refused the card comes back with the changes as they are now, and the message. */
export async function commitLoop(loop: Loop, message: string, state: string): Promise<void> {
  const done = await answerLoop(loop, [{ type: 'city.commit', cityId: loop.cityId, unitId: loop.unitId, message, state }])
  setDraft(commitDraft(loop), done ? '' : message)
  if (!done) set({ committing: true })
}

/** The card reports itself once painted. */
export function cardShown(loopId: string): void {
  const { focused } = get()
  if (focused?.loop.id === loopId && focused.shownAt === undefined) set({ focused: { ...focused, shownAt: performance.now() } })
}

/** Judged by when the key or button was pressed: a slow frame can hand the press over much later. */
export const isArmed = (focused: FocusedLoop | null): boolean => !!focused && seenLongEnough(focused.shownAt, window.event?.timeStamp ?? performance.now())

/** The second click of a double-click on the last report must not end the turn. */
const SAME_PRESS_MS = 500
let readAt = -Infinity

export function pressTurnButton(): void {
  const state = get()
  if (!state.snapshot) return
  const open = currentLoops(state)
  const button = turnButton(state.snapshot, open, state.focused?.loop.id)
  const target = open.find((l) => l.id === button.loopId)
  if (button.mode === 'end') {
    if (performance.now() - readAt > SAME_PRESS_MS) void finishTurn(false)
    return
  }
  if (!target) return
  if (button.mode === 'read') {
    if (!isArmed(state.focused)) return
    readAt = performance.now()
    void answerLoop(target, [{ type: 'loop.close', loopId: target.id }])
  } else if (button.mode === 'go') {
    if (state.focused) set({ passed: new Set(state.passed).add(state.focused.loop.id) })
    focusLoop(target)
  } else {
    set({ panel: null })
    document.querySelector<HTMLElement>('.loop-card')?.animate(
      [{ transform: 'none' }, { transform: 'translateX(-6px)' }, { transform: 'translateX(5px)' }, { transform: 'none' }],
      { duration: 220 },
    )
  }
}

/** Ends the turn, first saying what would stay open. */
export function endTurn(): void {
  const { snapshot } = get()
  if (!snapshot) return
  const left = needing(currentLoops(get()))
  if (left.length === 0) return void finishTurn(false)
  const shown = left.slice(0, 6).map((l) => loopHeadline(l, snapshot))
  const stopped = left.filter((l) => l.weight === 'blocking').length
  set({
    dialog: {
      title: `End turn ${snapshot.turn.number} with ${left.length} open?`,
      body: [
        ...shown,
        ...(left.length > shown.length ? [`and ${left.length - shown.length} more`] : []),
        '',
        stopped ? `${stopped === 1 ? 'One agent stays' : `${stopped} agents stay`} stopped until you answer.` : 'They carry over to the next turn.',
      ].join('\n'),
      confirm: 'End turn anyway',
      onConfirm: () => void finishTurn(true),
    },
  })
}

let bannerTimer: ReturnType<typeof setTimeout> | undefined

async function finishTurn(force: boolean): Promise<void> {
  const ending = get().snapshot?.turn.number ?? 0
  if (!(await dispatch({ type: 'turn.end', force })).ok) return
  set({ focused: null, allClear: false, passed: new Set(), banner: ending + 1 })
  clearTimeout(bannerTimer)
  bannerTimer = setTimeout(() => set({ banner: null }), 2200)
}

/* ------------------------------------------------------------------ ui */

export function selectUnit(unitId: string, options: { fly?: boolean } = {}): void {
  const { snapshot, focused } = get()
  const unit = snapshot?.units.find((u) => u.id === unitId)
  if (!unit) return
  set({
    selectedUnitId: unitId,
    selectedCityId: undefined,
    allClear: false,
    realmMode: false,
    groundMenu: null,
    answer: null,
    ...(focused && focused.loop.unitId !== unitId ? { focused: null, snoozing: false, committing: false } : {}),
  })
  if (options.fly) services.world?.flyTo(unit.hex)
}

export function selectCity(cityId: string, options: { fly?: boolean; open?: boolean } = {}): void {
  const city = get().snapshot?.cities.find((c) => c.id === cityId)
  if (!city) return
  set({ selectedCityId: cityId, selectedUnitId: undefined, focused: null, dock: false, allClear: false, groundMenu: null })
  if (options.open) openPanel({ kind: 'city', cityId })
  if (options.fly) services.world?.flyTo(city.hex)
}

export function deselect(): void {
  set({ selectedUnitId: undefined, selectedCityId: undefined, dock: false, focused: null, allClear: false, groundMenu: null, answer: null })
}

export const openPanel = (panel: Panel): void => set({ panel, dialog: null, groundMenu: null, realmMode: false })
export const closePanel = (): void => set({ panel: null })
export const togglePanel = (panel: Panel): void => (get().panel?.kind === panel.kind ? closePanel() : openPanel(panel))
export const ask = (dialog: Dialog): void => set({ dialog, groundMenu: null })
export const openPalette = (): void => set({ realmMode: true, panel: null, groundMenu: null })

export function openConversation(unitId = get().selectedUnitId): void {
  if (!unitId) return
  if (get().selectedUnitId !== unitId) selectUnit(unitId)
  ensureTranscript(unitId)
  set({ dock: true, panel: null })
}

export function openDiff(unitId = get().selectedUnitId, cityId = get().selectedCityId): void {
  const unit = get().snapshot?.units.find((u) => u.id === unitId)
  // Without a worktree of its own a unit's changes are the city's.
  if (unit) openPanel({ kind: 'diff', cityId: unit.cityId, unitId: unit.worktree ? unit.id : undefined })
  else if (cityId) openPanel({ kind: 'diff', cityId })
}

export const setDraft = (key: string, text: string): void => set({ drafts: { ...get().drafts, [key]: text } })

let toastId = 0
export function toast(level: Toast['level'], text: string, unitId?: string): void {
  const id = ++toastId
  set({ toasts: [...get().toasts.slice(-3), { id, level, text, unitId }] })
  setTimeout(() => dismissToast(id), level === 'error' ? 12_000 : 5000)
}
export const dismissToast = (id: number): void => set({ toasts: get().toasts.filter((t) => t.id !== id) })

/** Esc: closes the innermost thing that is open. */
export function back(): void {
  const state = get()
  const voice = services.voice?.getState()
  const active = document.activeElement
  const level = backLevel({
    voice: !!voice && (voice.speaking || !['idle', 'unavailable'].includes(voice.phase)),
    popup: !!state.groundMenu || !!state.answer,
    typing: active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement,
    dialog: !!state.dialog,
    panel: !!state.panel,
    snooze: state.snoozing || state.committing,
    card: !!state.focused,
    clear: state.allClear,
    dock: state.dock,
    selection: !!state.selectedUnitId || !!state.selectedCityId,
  })
  switch (level) {
    case 'voice': return services.voice?.cancel()
    case 'popup': return set({ groundMenu: null, answer: null })
    // A field inside a dialog or panel does not deserve an Esc of its own.
    case 'typing':
      if (state.dialog) return set({ dialog: null })
      ;(active as HTMLElement).blur()
      return state.panel ? closePanel() : set({ realmMode: false })
    case 'dialog': return set({ dialog: null })
    case 'panel': return closePanel()
    case 'snooze': return set({ snoozing: false, committing: false })
    case 'card': return set({ focused: null })
    case 'clear': return set({ allClear: false })
    case 'dock': return set({ dock: false })
    case 'selection': return deselect()
  }
}

/** Sends a unit on with the orders it has been holding. */
export const releaseQueue = (unit: Unit): Promise<void> =>
  perform({ type: 'commands', commands: [{ type: 'unit.order', unitId: unit.id, text: '', via: 'text' }], say: `${unit.name} goes on with its queued orders` })

/* ------------------------------------------------------------- intents */

/** Carries out what the command bar or voice understood. */
export async function perform(intent: Intent): Promise<void> {
  switch (intent.type) {
    case 'ui': return performUi(intent.action)
    case 'answer':
    case 'unclear': return set({ answer: intent.say })
    case 'commands': {
      const founding = intent.commands.find((c) => c.type === 'city.found')
      if (founding) return askTrust(founding)
      const { focused, snapshot } = get()
      const loop = focused?.loop
      if (loop && intent.commands.some((c) => settles(c, loop, standingRequest(loop, snapshot?.units ?? [])))) return void (await answerLoop(loop, intent.commands))
      if (await dispatchAll(intent.commands)) toast('done', intent.say)
    }
  }
}

function performUi(action: UiAction): void {
  const { selectedUnitId, selectedCityId, snapshot } = get()
  switch (action.kind) {
    case 'next-loop': return nextLoop()
    case 'previous-loop': return nextLoop(-1)
    case 'select-unit': return selectUnit(action.unitId, { fly: true })
    case 'select-city': return selectCity(action.cityId, { fly: true, open: true })
    case 'close-panel': return get().panel ? closePanel() : back()
    case 'open':
      if (action.panel === 'diff') return openDiff()
      if (action.panel === 'new-unit') {
        const cityId = selectedCityId ?? snapshot?.units.find((u) => u.id === selectedUnitId)?.cityId
        return openPanel({ kind: 'new-unit', cityId })
      }
      if (action.panel === 'terminal') {
        if (selectedUnitId) return openPanel({ kind: 'terminal', unitId: selectedUnitId, mode: 'engine' })
        return set({ answer: 'Select a unit first, then open its terminal.' })
      }
      return openPanel({ kind: action.panel })
  }
}
