import type { LoopKind, UnitStatus } from '@shared/types'
import type { MapCamera } from './camera'
import { CREST_PATHS, ENGINE_NAMES } from './crests'
import { layoutLabels, type LabelBox, type LabelSpot } from './labelLayout'
import { GEM_SIZE } from './markers'
import { bannerColor } from './palette'
import { FIGURE_HEIGHT, type Piece } from './pieces'
import { clamp } from './random'
import type { WorldCity, WorldModel, WorldUnit } from './types'

export interface LabelEvents {
  onUnit(id: string): void
  onCity(id: string): void
  onUnitHover(id: string | null): void
  /** Focus moved to a label by keyboard: bring its place into view. */
  onReveal(x: number, z: number): void
}

/** What an open loop asks of the user, in the flag's few words. */
const ASKS: Record<LoopKind, string> = {
  permission: 'Asks permission', question: 'Has a question', plan: 'Plan to review', form: 'Needs an answer', error: 'Ran into trouble',
  reply: 'Awaits your reply', unfinished: 'Left work unfinished', report: 'Has a report', stalled: 'Gone quiet', changes: 'Uncommitted work',
}
const STATUS_TEXT: Record<UnitStatus, string> = {
  dormant: 'Resting', starting: 'Setting out', idle: 'Idle', working: 'Working', waiting: 'Waiting', failed: 'Failed',
}

/** Zoom thresholds, in world units per pixel. */
const CLOSE = 0.0125
const MIDDLE = 0.034
const LAYOUT_INTERVAL = 90

interface Label {
  id: string
  element: HTMLButtonElement
  signature: string
  /** Anchor in the world: the label's bottom center stands here. */
  x: number
  y: number
  z: number
  forms: { width: number; height: number }[]
  formNames: string[]
  priority: number
  pinned: boolean
  /** An attention gem floats between the figure and its flag. */
  gem: boolean
  spot: LabelSpot
  shown: string
}

/**
 * City banners and unit flags as real buttons over the canvas. Every label stays in the document even when
 * the map has no room for it, so that keyboard and screen readers reach all of them; focus brings it back.
 */
export class Labels {
  readonly element = document.createElement('div')
  private readonly cities = new Map<string, Label>()
  private readonly units = new Map<string, Label>()
  private readonly cityList = list('Cities')
  private readonly unitList = list('Units')
  private readonly events: LabelEvents
  private readonly measure = document.createElement('canvas').getContext('2d')
  private hovered: string | null = null
  private focused: string | null = null
  private selected?: string
  private laidOutAt = 0
  private layoutPending = true

  constructor(events: LabelEvents) {
    this.events = events
    this.element.className = 'hx-labels'
    this.element.append(this.cityList, this.unitList)
    this.element.addEventListener('focusin', this.onFocus)
    this.element.addEventListener('focusout', () => {
      this.focused = null
      this.layoutPending = true
    })
  }

  /** Text widths change once the web fonts arrive. */
  remeasure(): void {
    for (const label of [...this.cities.values(), ...this.units.values()]) label.signature = ''
  }

  setHovered(unitId: string | null): void {
    if (this.hovered === unitId) return
    this.hovered = unitId
    this.layoutPending = true
  }

  update(model: WorldModel, pieces: ReadonlyMap<string, Piece>, cityTop: (city: WorldCity) => { x: number; y: number; z: number }): void {
    this.selected = model.selectedUnitId
    sync(this.cities, model.cities, this.cityList, (city) => this.createLabel(city.id, () => this.events.onCity(city.id)))
    sync(this.units, model.units, this.unitList, (unit) => {
      const label = this.createLabel(unit.id, () => this.events.onUnit(unit.id))
      label.element.addEventListener('pointerenter', () => this.events.onUnitHover(unit.id))
      label.element.addEventListener('pointerleave', () => this.events.onUnitHover(null))
      return label
    })
    for (const city of model.cities) {
      const label = this.cities.get(city.id)!
      Object.assign(label, cityTop(city))
      this.renderCity(label, city, model.selectedCityId === city.id)
    }
    const cityNames = new Map(model.cities.map((c) => [c.id, c.name]))
    for (const unit of model.units) {
      const label = this.units.get(unit.id)!
      this.renderUnit(label, unit, cityNames.get(unit.cityId), model.selectedUnitId === unit.id)
      const piece = pieces.get(unit.id)
      if (piece) this.follow(label, piece)
    }
    this.layoutPending = true
  }

  /** Marching units take their flags along. */
  followPieces(pieces: ReadonlyMap<string, Piece>): void {
    for (const [id, piece] of pieces) {
      const label = this.units.get(id)
      if (label) this.follow(label, piece)
    }
    this.layoutPending = true
  }

  private follow(label: Label, piece: Piece): void {
    label.x = piece.x
    label.y = piece.y + (FIGURE_HEIGHT + 0.12) * piece.scale
    label.z = piece.z
  }

  /** Whether the next frame must run even if nothing else changed. */
  get pending(): boolean {
    return this.layoutPending
  }

  position(camera: MapCamera, now: number, moved: boolean): void {
    if (!moved && !this.layoutPending) return
    const pixel = camera.pixel
    const scale = clamp(1.06 - (pixel - 0.01) * 7, 0.8, 1.06)
    const relayout = this.layoutPending || now - this.laidOutAt > LAYOUT_INTERVAL
    const free = camera.free()
    const gemHeight = Math.max(GEM_SIZE.world, GEM_SIZE.pixels * pixel) * 3.3
    const visible: { label: Label; x: number; y: number; edge: string }[] = []

    for (const [kind, labels] of [['city', this.cities], ['unit', this.units]] as const) {
      for (const label of labels.values()) {
        const at = camera.project(label.x, label.y + (label.gem ? gemHeight : 0), label.z)
        const off = at.behind || at.x < 0 || at.y < 0 || at.x > camera.width || at.y > camera.height + 20
        let edge = ''
        if (label.pinned) edge = clampToEdge(at, free, kind === 'city' ? 60 : 46)
        else if (off) {
          this.show(label, '', '')
          label.spot = { form: -1, dx: 0, dy: 0 }
          continue
        }
        visible.push({ label, x: at.x, y: at.y, edge })
      }
    }

    if (relayout) {
      this.laidOutAt = now
      this.layoutPending = false
      const boxes: LabelBox[] = visible.map(({ label, x, y, edge }) => {
        const first = this.firstForm(label, pixel, edge !== '')
        return {
          id: label.id, x, y, priority: label.priority + (label.id === this.focused || label.id === this.hovered ? 1000 : 0),
          pinned: label.pinned || label.id === this.focused,
          movable: this.cities.has(label.id),
          forms: label.forms.slice(first).map((f) => ({ width: f.width * scale, height: f.height * scale })),
          current: label.spot.form < 0 ? undefined : Math.max(0, label.spot.form - first),
        }
      })
      const spots = layoutLabels(boxes)
      for (const { label, edge } of visible) {
        const spot = spots.get(label.id)!
        label.spot = spot.form < 0 ? spot : { ...spot, form: spot.form + this.firstForm(label, pixel, edge !== '') }
      }
    }

    for (const { label, x, y, edge } of visible) {
      this.show(label, label.spot.form < 0 ? '' : label.formNames[label.spot.form]!, edge)
      const left = Math.round((x + label.spot.dx) * 2) / 2
      const top = Math.round((y + label.spot.dy) * 2) / 2
      label.element.style.transform = `translate(${left}px, ${top}px) translate(-50%, -100%) scale(${scale.toFixed(3)})`
    }
  }

  /** How much a label may say from this far away. */
  private firstForm(label: Label, pixel: number, atEdge: boolean): number {
    const isCity = this.cities.has(label.id)
    if (label.id === this.hovered || label.id === this.focused || (label.id === this.selected && !atEdge)) return 0
    if (isCity) return pixel < 0.055 && !atEdge ? 0 : 1
    if (atEdge) return 1
    if (label.pinned) return pixel < 0.028 ? 0 : 1
    return pixel < CLOSE ? 0 : pixel < MIDDLE ? 1 : 2
  }

  private show(label: Label, form: string, edge: string): void {
    const key = `${form}|${edge}`
    if (label.shown === key) return
    label.shown = key
    label.element.dataset['form'] = form || 'hidden'
    if (edge) label.element.dataset['edge'] = edge
    else delete label.element.dataset['edge']
  }

  private createLabel(id: string, onClick: () => void): Label {
    const element = document.createElement('button')
    element.type = 'button'
    element.dataset['id'] = id
    element.addEventListener('click', onClick)
    return {
      id, element, signature: '', x: 0, y: 0, z: 0, forms: [], formNames: [], priority: 0, pinned: false, gem: false,
      spot: { form: -1, dx: 0, dy: 0 }, shown: '',
    }
  }

  private text(value: string, font: string): number {
    if (!this.measure) return value.length * 7
    this.measure.font = font
    return this.measure.measureText(value).width
  }

  private renderCity(label: Label, city: WorldCity, selected: boolean): void {
    label.pinned = city.loop?.weight === 'blocking'
    label.priority = 60 + city.size + (selected ? 200 : 0) + (label.pinned ? 100 : 0)
    const signature = JSON.stringify([city, selected])
    if (label.signature === signature) return
    label.signature = signature

    const el = label.element
    el.className = 'hx-city'
    el.style.setProperty('--banner', bannerColor(city.color))
    el.style.zIndex = String(Math.round(label.priority))
    flag(el, 'selected', selected)
    flag(el, 'missing', city.missing)
    el.dataset['loop'] = city.loop?.weight ?? ''
    el.setAttribute('aria-pressed', String(selected))
    el.setAttribute('aria-label', [
      `City ${city.name}`,
      city.missing && 'directory missing',
      plural(city.units, 'unit'),
      city.working > 0 && `${city.working} working`,
      city.backlog > 0 && `${plural(city.backlog, 'order')} in backlog`,
      city.changedFiles > 0 && `${plural(city.changedFiles, 'changed file')}`,
      city.loop && `${city.loop.weight === 'blocking' ? 'Needs you: ' : ''}${ASKS[city.loop.kind]}`,
    ].filter(Boolean).join(', '))

    el.replaceChildren(
      span('hx-city-units', String(city.units)),
      span('hx-city-name', city.name),
      ...(city.working ? [span('hx-city-working', String(city.working), icon('gear'))] : []),
      ...(city.backlog ? [span('hx-city-backlog', String(city.backlog), icon('scroll'))] : []),
      ...(city.loop ? [span('hx-badge', city.loop.weight === 'blocking' ? '!' : '')] : []),
    )
    const name = this.text(city.name.toUpperCase(), '600 13px "Josefin Sans", Futura, sans-serif') + city.name.length * 1.05
    const extras = (city.working ? 34 : 0) + (city.backlog ? 34 : 0) + (city.loop ? 14 : 0)
    label.formNames = ['full', 'name']
    label.forms = [{ width: Math.min(190, name) + 52 + extras, height: 32 }, { width: Math.min(190, name) + 26, height: 28 }]
  }

  private renderUnit(label: Label, unit: WorldUnit, city: string | undefined, selected: boolean): void {
    const blocking = unit.loop?.weight === 'blocking'
    label.pinned = blocking || selected
    label.gem = unit.loop?.weight === 'attention'
    label.priority = (blocking ? 100 : unit.loop?.weight === 'attention' ? 40 : unit.status === 'working' ? 20 : unit.status === 'dormant' ? 0 : 10) + (selected ? 200 : 0)
    const line = unit.loop && unit.loop.weight !== 'housekeeping' ? ASKS[unit.loop.kind] : unit.activity || STATUS_TEXT[unit.status]
    const signature = JSON.stringify([unit.name, unit.engine, unit.status, unit.color, line, unit.loop, selected, city, unit.escorts.length])
    if (label.signature === signature) return
    label.signature = signature

    const el = label.element
    el.className = 'hx-unit'
    el.style.setProperty('--banner', bannerColor(unit.color))
    el.style.zIndex = String(label.priority)
    el.dataset['engine'] = unit.engine
    el.dataset['status'] = unit.status
    el.dataset['loop'] = unit.loop?.weight ?? ''
    flag(el, 'selected', selected)
    el.setAttribute('aria-pressed', String(selected))
    const escorts = unit.escorts.filter((e) => e.status === 'working').length
    el.setAttribute('aria-label', [
      unit.name, ENGINE_NAMES[unit.engine], city && `in ${city}`, STATUS_TEXT[unit.status].toLowerCase(),
      unit.activity, escorts > 0 && plural(escorts, 'escort'),
      unit.loop && `${blocking ? 'Needs you: ' : ''}${ASKS[unit.loop.kind]}`,
    ].filter(Boolean).join(', '))

    const body = span('hx-unit-body')
    body.append(span('hx-unit-name', unit.name), span('hx-unit-line', line))
    el.replaceChildren(crest(unit.engine), body)
    const name = this.text(unit.name, '700 14px "Alegreya Sans", "Avenir Next", sans-serif')
    const activity = this.text(line, '500 12.5px "Alegreya Sans", "Avenir Next", sans-serif')
    label.formNames = ['full', 'name', 'pip']
    label.forms = [
      { width: Math.min(196, Math.max(name, activity)) + 44, height: 40 },
      { width: Math.min(150, name) + 40, height: 28 },
      { width: 26, height: 28 },
    ]
  }

  private readonly onFocus = (e: FocusEvent): void => {
    const id = (e.target as HTMLElement).dataset['id']
    const label = id ? (this.units.get(id) ?? this.cities.get(id)) : undefined
    if (!label) return
    this.focused = label.id
    this.layoutPending = true
    if (label.element.matches(':focus-visible')) this.events.onReveal(label.x, label.z)
  }
}

/** Keeps labels in model order, creating and removing only what changed so that focus survives. */
function sync<T extends { id: string }>(labels: Map<string, Label>, items: readonly T[], parent: HTMLElement, create: (item: T) => Label): void {
  const wanted = new Set(items.map((i) => i.id))
  for (const [id, label] of labels) {
    if (wanted.has(id)) continue
    label.element.remove()
    labels.delete(id)
  }
  for (const item of items) {
    if (labels.has(item.id)) continue
    const label = create(item)
    labels.set(item.id, label)
    parent.append(label.element)
  }
}

/** Pulls an off-screen point back to the border of the free area and says which side it left by. */
function clampToEdge(at: { x: number; y: number; behind: boolean }, free: { left: number; top: number; width: number; height: number }, margin: number): string {
  // Behind the camera means below the screen: the camera looks north and down.
  if (at.behind) at.y = free.top + free.height + 1000
  const right = free.left + free.width
  const bottom = free.top + free.height
  const edge = at.y < free.top + 8 ? 'top' : at.y > bottom + 30 ? 'bottom' : at.x < free.left ? 'left' : at.x > right ? 'right' : ''
  if (edge) {
    at.x = clamp(at.x, free.left + margin + 12, right - margin - 12)
    at.y = clamp(at.y, free.top + 46, bottom - 16)
  }
  return edge
}

function list(name: string): HTMLElement {
  const el = document.createElement('div')
  el.setAttribute('role', 'group')
  el.setAttribute('aria-label', name)
  return el
}

function flag(el: HTMLElement, name: string, on: boolean): void {
  if (on) el.dataset[name] = ''
  else delete el.dataset[name]
}

function span(className: string, text = '', before?: Element): HTMLSpanElement {
  const el = document.createElement('span')
  el.className = className
  if (before) el.append(before)
  if (text) el.append(text)
  return el
}

const plural = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? '' : 's'}`

const ICONS = {
  gear: 'M10.6 2h2.8l.5 2.6 1.7.7 2.2-1.5 2 2-1.5 2.2.7 1.7 2.6.5v2.8l-2.6.5-.7 1.7 1.5 2.2-2 2-2.2-1.5-1.7.7-.5 2.6h-2.8l-.5-2.6-1.7-.7-2.2 1.5-2-2 1.5-2.2-.7-1.7L2.4 13.4v-2.8l2.6-.5.7-1.7-1.5-2.2 2-2 2.2 1.5 1.7-.7ZM12 8.6a3.4 3.4 0 1 0 0 6.8 3.4 3.4 0 0 0 0-6.8Z',
  scroll: 'M6 3h11a3 3 0 0 1 3 3v1.5h-3V18a3 3 0 0 1-3 3H5a3 3 0 0 1-3-3v-1.5h3V4a1 1 0 0 1 1-1Zm2.5 4v2h5.5V7Zm0 4v2h5.5v-2Z',
}

function svg(path: string, className: string): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg'
  const el = document.createElementNS(ns, 'svg')
  el.setAttribute('viewBox', '0 0 24 24')
  el.setAttribute('aria-hidden', 'true')
  el.setAttribute('class', className)
  const p = document.createElementNS(ns, 'path')
  p.setAttribute('d', path)
  p.setAttribute('fill-rule', 'evenodd')
  el.append(p)
  return el
}

const icon = (name: keyof typeof ICONS): SVGSVGElement => svg(ICONS[name], 'hx-icon')

function crest(engine: WorldUnit['engine']): HTMLSpanElement {
  const el = span('hx-crest')
  el.append(svg(CREST_PATHS[engine], ''))
  return el
}
