import type { GroundPoint, MapCamera } from './camera'
import { clamp } from './random'

/** What the user did, in pixels relative to the map. */
export interface ControlEvents {
  /** The camera moved, or is about to. */
  onMove(): void
  onHover(at: { x: number; y: number } | null): void
  onClick(at: { x: number; y: number }): void
  onContextMenu(at: { x: number; y: number; clientX: number; clientY: number }): void
}

/** A press that travels further than this is a drag. */
const SLOP = 5
const PAN_KEYS: Record<string, [number, number]> = {
  ArrowLeft: [-1, 0], KeyA: [-1, 0],
  ArrowRight: [1, 0], KeyD: [1, 0],
  ArrowUp: [0, -1], KeyW: [0, -1],
  ArrowDown: [0, 1], KeyS: [0, 1],
}

/** Whether keys belong to whatever has focus rather than to the map. */
export function keyboardIsTaken(el: Element | null): boolean {
  if (!el) return false
  if (el.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])')) return true
  // Widgets that use arrow keys themselves.
  return el.closest('[role="listbox"], [role="menu"], [role="menubar"], [role="tablist"], [role="radiogroup"], [role="slider"], [role="grid"], [role="tree"], [role="dialog"], dialog') !== null
}

/**
 * Trackpads and mice send the same event. Chromium reports a precise trackpad step as
 * `wheelDelta = -3 * delta`, and a mouse notch as a multiple of 120 that does not match its delta.
 */
export function isTrackpad(e: Pick<WheelEvent, 'deltaMode' | 'deltaX' | 'deltaY'> & { wheelDeltaY?: number }): boolean {
  if (e.deltaMode !== 0) return false
  if (e.deltaX !== 0) return true
  if (e.wheelDeltaY === undefined) return !Number.isInteger(e.deltaY) || Math.abs(e.deltaY) < 40
  const notch = e.wheelDeltaY !== 0 && e.wheelDeltaY % 120 === 0
  return e.wheelDeltaY === -3 * e.deltaY && !(notch && Math.abs(e.deltaY) >= 100)
}

export class Controls {
  private readonly root: HTMLElement
  private readonly camera: MapCamera
  private readonly events: ControlEvents
  private readonly abort = new AbortController()
  private press?: { id: number; x: number; y: number; held: GroundPoint; dragging: boolean }
  private samples: { x: number; z: number; at: number }[] = []
  private glide = { x: 0, z: 0 }
  private readonly keys = new Set<string>()
  private keySpeed = 0
  /** A gesture keeps the device it started with: trackpad momentum ends in steps that look like anything. */
  private wheel = { trackpad: false, at: 0 }
  reducedMotion = false

  constructor(root: HTMLElement, surface: HTMLElement, camera: MapCamera, events: ControlEvents) {
    this.root = root
    this.camera = camera
    this.events = events
    const { signal } = this.abort
    surface.addEventListener('pointerdown', this.onDown, { signal })
    surface.addEventListener('pointermove', this.onPointerMove, { signal })
    surface.addEventListener('pointerup', this.onUp, { signal })
    surface.addEventListener('pointercancel', this.onCancel, { signal })
    surface.addEventListener('pointerleave', () => this.events.onHover(null), { signal })
    root.addEventListener('contextmenu', this.onContextMenu, { signal })
    root.addEventListener('wheel', this.onWheel, { signal, passive: false })
    window.addEventListener('keydown', this.onKeyDown, { signal })
    window.addEventListener('keyup', (e) => this.keys.delete(e.code), { signal })
    window.addEventListener('blur', () => this.keys.clear(), { signal })
  }

  dispose(): void {
    this.abort.abort()
  }

  get dragging(): boolean {
    return this.press?.dragging ?? false
  }

  /** Keys and the glide after a drag. Returns whether the camera moved. */
  animate(seconds: number): boolean {
    let moved = false
    if (this.keys.size) {
      let dx = 0
      let dz = 0
      for (const key of this.keys) {
        dx += PAN_KEYS[key]![0]
        dz += PAN_KEYS[key]![1]
      }
      this.keySpeed = this.reducedMotion ? 1 : Math.min(1, this.keySpeed + seconds * 6)
      const step = this.camera.view.distance * 0.85 * this.keySpeed * seconds
      const length = Math.hypot(dx, dz)
      if (length) this.camera.panBy((dx / length) * step, (dz / length) * step)
      moved = true
    } else this.keySpeed = 0

    const speed = Math.hypot(this.glide.x, this.glide.z)
    if (speed > this.camera.view.distance * 0.01) {
      this.camera.panBy(this.glide.x * seconds, this.glide.z * seconds)
      const drag = Math.exp(-seconds * 5.5)
      this.glide.x *= drag
      this.glide.z *= drag
      moved = true
    } else this.glide = { x: 0, z: 0 }
    return moved
  }

  stop(): void {
    this.glide = { x: 0, z: 0 }
  }

  private at(e: MouseEvent): { x: number; y: number } {
    const box = this.root.getBoundingClientRect()
    return { x: e.clientX - box.left, y: e.clientY - box.top }
  }

  private readonly onDown = (e: PointerEvent): void => {
    // Control-click is a right click on a Mac.
    if (e.button !== 0 || e.ctrlKey || this.press) return
    this.stop()
    const { x, y } = this.at(e)
    this.press = { id: e.pointerId, x, y, held: this.camera.groundAt(x, y), dragging: false }
    this.samples = []
    ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
  }

  private readonly onPointerMove = (e: PointerEvent): void => {
    const at = this.at(e)
    const p = this.press
    if (!p || p.id !== e.pointerId) {
      this.events.onHover(at)
      return
    }
    if (!p.dragging) {
      if (Math.hypot(at.x - p.x, at.y - p.y) < SLOP) return
      p.dragging = true
      p.held = this.camera.groundAt(p.x, p.y)
      this.root.dataset['dragging'] = ''
      this.events.onHover(null)
    }
    this.camera.dragTo(p.held, at.x, at.y)
    this.samples.push({ x: this.camera.view.x, z: this.camera.view.z, at: e.timeStamp })
    if (this.samples.length > 6) this.samples.shift()
    this.events.onMove()
  }

  private readonly onUp = (e: PointerEvent): void => {
    const p = this.press
    if (!p || p.id !== e.pointerId) return
    this.press = undefined
    delete this.root.dataset['dragging']
    if (!p.dragging) {
      this.events.onClick(this.at(e))
      return
    }
    const first = this.samples[0]
    const last = this.samples.at(-1)
    if (!this.reducedMotion && first && last && last.at > first.at && e.timeStamp - last.at < 60) {
      const seconds = (last.at - first.at) / 1000
      const limit = this.camera.view.distance * 3
      this.glide = {
        x: clamp((last.x - first.x) / seconds, -limit, limit),
        z: clamp((last.z - first.z) / seconds, -limit, limit),
      }
      this.events.onMove()
    }
  }

  private readonly onCancel = (): void => {
    this.press = undefined
    delete this.root.dataset['dragging']
  }

  private readonly onContextMenu = (e: MouseEvent): void => {
    e.preventDefault()
    if (this.press?.dragging) return
    this.press = undefined
    this.events.onContextMenu({ ...this.at(e), clientX: e.clientX, clientY: e.clientY })
  }

  private readonly onWheel = (e: WheelEvent): void => {
    e.preventDefault()
    this.stop()
    const { x, y } = this.at(e)
    const continuing = e.timeStamp - this.wheel.at < 180
    if (!continuing) this.wheel.trackpad = isTrackpad(e as WheelEvent & { wheelDeltaY?: number })
    this.wheel.at = e.timeStamp

    if (e.ctrlKey) {
      this.camera.zoomBy(Math.exp(-clamp(e.deltaY, -30, 30) * 0.012), x, y, true)
    } else if (this.wheel.trackpad) {
      const from = this.camera.groundAt(x, y)
      this.camera.dragTo(from, x - e.deltaX, y - e.deltaY)
    } else if (e.shiftKey || (e.deltaX !== 0 && e.deltaY === 0)) {
      const from = this.camera.groundAt(x, y)
      this.camera.dragTo(from, x - (e.deltaX || e.deltaY), y)
    } else {
      const notches = e.deltaMode === 0 ? clamp(e.deltaY / 100, -2.5, 2.5) : clamp(e.deltaY / 3, -2.5, 2.5)
      // Accelerated Mac mice send tiny first notches; make every notch count.
      const strength = Math.sign(notches) * Math.max(0.35, Math.abs(notches))
      this.camera.zoomBy(Math.exp(-strength * 0.2), x, y, this.reducedMotion)
    }
    this.events.onMove()
  }

  private readonly onKeyDown = (e: KeyboardEvent): void => {
    if (!PAN_KEYS[e.code] || e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented) return
    if (keyboardIsTaken(document.activeElement)) return
    e.preventDefault()
    this.stop()
    this.keys.add(e.code)
    this.events.onMove()
  }
}
