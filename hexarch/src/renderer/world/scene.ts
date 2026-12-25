import { hexEquals, hexKey, hexToWorld, worldToHex } from '@shared/hex'
import type { Hex } from '@shared/types'
import { Color, DirectionalLight, Fog, HemisphereLight, NoToneMapping, PCFShadowMap, Scene, WebGLRenderer } from 'three'
import { MapCamera, type Insets } from './camera'
import { CityMesh } from './cityMesh'
import { Clouds } from './clouds'
import { Controls } from './controls'
import { createWorldUniforms } from './glsl'
import { Ground } from './ground'
import { Labels } from './labels'
import { Markers, type MarkerSet } from './markers'
import { createNoiseTexture } from './noiseTexture'
import { HAZE } from './palette'
import { FIGURE_HEIGHT, FIGURE_SCALE, Pieces } from './pieces'
import { clamp } from './random'
import type { WorldCanvasProps, WorldCity, WorldModel } from './types'
import { viewChannel } from './viewChannel'

export type SceneCallbacks = Pick<WorldCanvasProps, 'onSelectUnit' | 'onSelectCity' | 'onDeselect' | 'onMoveUnit' | 'onGroundMenu'>
export type SceneHealth = 'ok' | 'lost'

const CLOSE_DISTANCE = 10.5
const DEFAULT_DISTANCE = 22
/** Frames per second while only water and flags move. */
const AMBIENT_FPS = { focused: 30, resting: 20, unfocused: 8 }
const RESTING_AFTER = 20_000
const SHADOW_SIZE = 2048

type Target = { kind: 'unit' | 'city'; id: string } | { kind: 'ground'; hex: Hex; open: boolean }

/** The map itself, free of React. Draws when something changed, and slowly when nothing does. */
export class WorldScene {
  onHealth: (health: SceneHealth) => void = () => {}
  private readonly container: HTMLElement
  private readonly canvas = document.createElement('canvas')
  private readonly renderer: WebGLRenderer
  private readonly scene = new Scene()
  private readonly fog = new Fog(HAZE, 30, 120)
  private readonly sun = new DirectionalLight('#ffdfae', 3.1)
  private readonly uniforms = createWorldUniforms()
  private readonly camera = new MapCamera()
  private readonly ground: Ground
  private readonly clouds: Clouds
  private readonly pieces: Pieces
  private readonly markers: Markers
  private readonly labels: Labels
  private readonly controls: Controls
  private readonly cities = new Map<string, CityMesh>()
  private readonly callbacks: () => SceneCallbacks
  private readonly abort = new AbortController()
  private readonly resizeObserver: ResizeObserver
  private readonly motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)')
  private model?: WorldModel
  private hoveredUnit: string | null = null
  /** Until the user moves the camera, it keeps framing the realm as it loads. */
  private untouched = true

  private raf = 0
  private timer = 0
  private last = 0
  private lastInput = performance.now()
  private dirty = true
  private cameraMoved = true
  private shadowView = { x: Infinity, z: Infinity, distance: 1 }
  private slowFrames = 0
  private pixelRatio = 1
  private lost = false

  constructor(container: HTMLElement, callbacks: () => SceneCallbacks) {
    this.container = container
    this.callbacks = callbacks
    // Throws when WebGL is unavailable; the component turns that into a message.
    this.renderer = new WebGLRenderer({ canvas: this.canvas, antialias: true })
    this.renderer.toneMapping = NoToneMapping
    this.renderer.shadowMap.enabled = true
    this.renderer.shadowMap.type = PCFShadowMap
    this.renderer.shadowMap.autoUpdate = false
    this.renderer.info.autoReset = false
    this.canvas.setAttribute('aria-hidden', 'true')

    this.uniforms.uNoise.value = createNoiseTexture()
    this.scene.background = new Color(HAZE)
    this.scene.fog = this.fog
    this.scene.add(new HemisphereLight('#cfdcea', '#a58d63', 1.75), this.sun, this.sun.target)
    this.sun.castShadow = true
    this.sun.shadow.mapSize.set(SHADOW_SIZE, SHADOW_SIZE)
    this.sun.shadow.radius = 2.4
    this.sun.shadow.intensity = 0.82

    this.ground = new Ground(this.uniforms)
    this.clouds = new Clouds(this.uniforms)
    this.pieces = new Pieces(this.uniforms, this.ground)
    this.markers = new Markers(this.uniforms)
    this.scene.add(this.ground.group, this.clouds.group, this.pieces.group, this.markers.group)

    this.labels = new Labels({
      onUnit: (id) => this.select('unit', id),
      onCity: (id) => this.select('city', id),
      onUnitHover: (id) => this.hoverUnit(id),
      onReveal: (x, z) => this.reveal(x, z),
    })
    container.append(this.canvas, this.labels.element)
    this.controls = new Controls(container, this.canvas, this.camera, {
      onMove: () => {
        this.untouched = false
        this.cameraMoved = true
        this.wake()
      },
      onHover: (at) => this.hover(at),
      onClick: (at) => this.click(at),
      onContextMenu: (at) => this.contextMenu(at),
    })

    const { signal } = this.abort
    this.canvas.addEventListener('webglcontextlost', this.onLost, { signal })
    this.canvas.addEventListener('webglcontextrestored', this.onRestored, { signal })
    document.addEventListener('visibilitychange', () => this.wake(), { signal })
    window.addEventListener('focus', () => this.wake(), { signal })
    this.motionQuery.addEventListener('change', this.onMotionPreference, { signal })
    this.onMotionPreference()
    void document.fonts.ready.then(() => {
      if (signal.aborted || !this.model) return
      this.labels.remeasure()
      this.updateLabels(this.model)
      this.wake()
    })
    this.resizeObserver = new ResizeObserver(() => this.resize())
    this.resizeObserver.observe(container)
    this.resize()
  }

  /* ---------------------------------------------------------- outside */

  setModel(model: WorldModel): void {
    if (model === this.model) return
    const before = this.model
    this.model = model
    const landChanged = this.ground.update(model)
    this.camera.bounds = this.ground.bounds()
    this.updateCities(model, landChanged)
    this.pieces.update(model, this.still)
    this.updateMarkers(model)
    this.updateLabels(model)
    this.markSelection(model)
    // Selecting something opens panels; the map must not slide about when they change the insets.
    if (model.selectedUnitId ?? model.selectedCityId) this.untouched = false
    if (this.untouched && (!before || before.cities.length !== model.cities.length)) this.frameAll(!before || this.still)
    this.shadowView.x = Infinity
    this.dirty = true
    this.wake()
  }

  setInsets(insets: Insets): void {
    this.camera.insets = insets
    this.cameraMoved = true
    if (this.untouched && this.model) this.frameAll(true)
    this.wake()
  }

  flyTo(hex: Hex, options: { close?: boolean } = {}): void {
    const now = this.camera.view.distance
    const distance = options.close ? Math.min(now, CLOSE_DISTANCE) : Math.min(now, DEFAULT_DISTANCE * 1.4)
    this.fly(hexToWorld(hex), distance)
  }

  frameAll(instantly = this.still): void {
    const model = this.model
    if (!model) return
    this.controls.stop()
    const points = [...model.cities, ...model.units].map((p) => hexToWorld(p.hex))
    if (points.length) this.camera.frame(points.flatMap(({ x, z }) => [{ x: x - 1.6, z: z - 1.8 }, { x: x + 1.6, z: z + 1.5 }]), instantly)
    else this.camera.flyTo({ x: 0, z: 0 }, 30, instantly)
    this.cameraMoved = true
    this.wake()
  }

  zoomBy(factor: number): void {
    this.untouched = false
    this.camera.zoomBy(factor, undefined, undefined, this.still)
    this.cameraMoved = true
    this.wake()
  }

  /** Draw statistics of the last frame, for tuning. */
  stats(): { calls: number; triangles: number; pixelRatio: number; distance: number } {
    const { calls, triangles } = this.renderer.info.render
    return { calls, triangles, pixelRatio: this.pixelRatio, distance: this.camera.view.distance }
  }

  dispose(): void {
    this.abort.abort()
    cancelAnimationFrame(this.raf)
    clearTimeout(this.timer)
    this.resizeObserver.disconnect()
    this.controls.dispose()
    for (const city of this.cities.values()) city.dispose()
    this.ground.dispose()
    this.clouds.dispose()
    this.pieces.dispose()
    this.markers.dispose()
    this.uniforms.uNoise.value?.dispose()
    this.sun.dispose()
    this.renderer.dispose()
    // Browsers allow only a few live contexts; do not wait for garbage collection.
    this.renderer.forceContextLoss()
    this.canvas.remove()
    this.labels.element.remove()
    viewChannel.publish([])
  }

  /* ----------------------------------------------------------- model */

  private updateCities(model: WorldModel, landChanged: boolean): void {
    const alive = new Set(model.cities.map((c) => c.id))
    for (const [id, mesh] of this.cities) {
      if (alive.has(id)) continue
      this.removeCity(id, mesh)
    }
    for (const city of model.cities) {
      let mesh = this.cities.get(city.id)
      const fresh = !mesh || mesh.signature !== CityMesh.signatureOf(city)
      if (fresh) {
        if (mesh) this.removeCity(city.id, mesh)
        mesh = new CityMesh(city, this.uniforms)
        this.cities.set(city.id, mesh)
        this.scene.add(mesh.mesh)
      }
      if (fresh || landChanged) {
        const { x, z } = hexToWorld(city.hex)
        mesh!.mesh.position.set(x, this.ground.heightAt(x, z), z)
      }
      mesh!.setBustle(city.working ? clamp(0.55 + city.working * 0.15, 0, 1) : 0)
    }
  }

  private removeCity(id: string, mesh: CityMesh): void {
    this.scene.remove(mesh.mesh)
    mesh.dispose()
    this.cities.delete(id)
  }

  private cityTop(city: WorldCity): { x: number; y: number; z: number } {
    const mesh = this.cities.get(city.id)!
    const { x, y, z } = mesh.mesh.position
    return { x, y: y + mesh.height + 0.08, z }
  }

  private updateLabels(model: WorldModel): void {
    this.labels.update(model, this.pieces.byId, (city) => this.cityTop(city))
  }

  private updateMarkers(model: WorldModel): void {
    const set: MarkerSet = { beams: [], gems: [], pennants: [], smoke: [], motes: [] }
    for (const p of this.pieces.byId.values()) {
      const { loop, status, engine, id } = p.unit
      const { x, y, z, scale } = p
      // A unit whose request was put off still waits, but no longer shouts.
      if (loop?.weight === 'blocking') set.beams.push({ x, y, z, strength: 1 })
      else if (status === 'waiting') set.beams.push({ x, y, z, strength: 0.25 })
      if (loop?.weight === 'attention') set.gems.push({ x, y: y + FIGURE_HEIGHT * scale + 0.04, z })
      if (loop?.weight === 'housekeeping') set.pennants.push({ x: x - 0.3 * scale, y: y + 0.03, z: z - 0.12 })
      if (status === 'failed') set.smoke.push({ x: x + 0.02, y: y + 0.72 * scale, z: z + 0.32 * scale, dark: true })
      if (status === 'working') {
        const size = scale * FIGURE_SCALE
        if (engine === 'codex') set.motes.push({ x: x + 0.29 * size, y: y + 0.18 * size, z: z + 0.5 * size, scale: size, phase: p.phase, sparks: true })
        else set.motes.push({ x: x + (engine === 'claude' ? 0.29 : 0) * size, y: y + 1.05 * size, z: z + 0.12 * size, scale: size, phase: p.phase, sparks: false })
      }
      if (id === model.selectedUnitId) set.halo = { x, y, z, radius: 0.56 * scale }
    }
    for (const city of model.cities) {
      const mesh = this.cities.get(city.id)!
      const { x, y, z } = mesh.mesh.position
      if (city.loop?.weight === 'blocking') set.beams.push({ x, y, z, strength: 1 })
      if (city.loop?.weight === 'attention') set.gems.push({ x: x + 0.5, y: y + mesh.height, z })
      if (city.loop?.weight === 'housekeeping') set.pennants.push({ x: x + 0.62, y: y + 0.03, z: z + 0.5 })
      if (city.working) {
        for (const c of mesh.chimneys.slice(0, city.working + 1)) set.smoke.push({ x: x + c.x, y: y + c.y, z: z + c.z, dark: false })
      }
    }
    this.markers.set(set)
  }

  private markSelection(model: WorldModel): void {
    const city = model.cities.find((c) => c.id === model.selectedCityId)
    if (city) this.uniforms.uSelected.value.set(city.hex.q, city.hex.r, 1, 0)
    else this.uniforms.uSelected.value.z = 0
    if (!model.selectedUnitId) this.uniforms.uHover.value.w = 0
  }

  /* ------------------------------------------------------ interaction */

  private get still(): boolean {
    return this.motionQuery.matches
  }

  private fly(point: { x: number; z: number }, distance: number): void {
    this.untouched = false
    this.controls.stop()
    this.camera.flyTo(point, distance, this.still)
    this.cameraMoved = true
    this.wake()
  }

  private reveal(x: number, z: number): void {
    const at = this.camera.project(x, 0, z)
    const f = this.camera.free()
    const inside = !at.behind && at.x > f.left + 40 && at.x < f.left + f.width - 40 && at.y > f.top + 60 && at.y < f.top + f.height - 20
    if (!inside) this.fly({ x, z }, this.camera.view.distance)
  }

  private select(kind: 'unit' | 'city', id: string): void {
    const place = kind === 'unit' ? this.pieces.byId.get(id) : this.cities.get(id)?.mesh.position
    if (place) this.reveal(place.x, place.z)
    if (kind === 'unit') this.callbacks().onSelectUnit(id)
    else this.callbacks().onSelectCity(id)
  }

  /** What is under a pixel: figures first, as they stand in front of their hex. */
  private pick(px: number, py: number): Target | null {
    const model = this.model
    if (!model) return null
    const pixel = this.camera.pixel
    let best: { id: string; z: number } | undefined
    for (const p of this.pieces.byId.values()) {
      const foot = this.camera.project(p.x, p.y, p.z)
      const head = this.camera.project(p.x, p.y + FIGURE_HEIGHT * p.scale, p.z)
      const reach = Math.max(9, (0.34 * p.scale) / pixel)
      const inside = py < foot.y + reach * 0.7 && py > head.y - 4 && Math.abs(px - foot.x) < reach
      if (inside && !foot.behind && (!best || p.z > best.z)) best = { id: p.unit.id, z: p.z }
    }
    if (best) return { kind: 'unit', id: best.id }

    let { x, z } = this.camera.groundAt(px, py)
    const eye = this.camera.three.position
    for (let i = 0; i < 5; i++) {
      // Walk along the view ray to the height of the land found so far.
      const t = this.ground.heightAt(x, z) / eye.y
      const flat = this.camera.groundAt(px, py)
      x = flat.x + (eye.x - flat.x) * t
      z = flat.z + (eye.z - flat.z) * t
    }
    const hex = worldToHex(x, z)
    const city = model.cities.find((c) => hexEquals(c.hex, hex))
    if (city) return { kind: 'city', id: city.id }
    return { kind: 'ground', hex, open: this.ground.isOpen(hex) }
  }

  private hover(at: { x: number; y: number } | null): void {
    this.lastInput = performance.now()
    const target = at && this.pick(at.x, at.y)
    this.hoverUnit(target?.kind === 'unit' ? target.id : null)
    const hover = this.uniforms.uHover.value
    const before = hover.clone()
    const commanding = this.model?.selectedUnitId !== undefined
    if (target?.kind === 'ground' && (target.open || commanding)) hover.set(target.hex.q, target.hex.r, commanding ? 1 : 0.55, target.open ? 0 : 1)
    else hover.z = 0
    const cursor = target && target.kind !== 'ground' ? 'pick' : target && commanding && !target.open ? 'blocked' : ''
    if (this.container.dataset['hover'] !== cursor) this.container.dataset['hover'] = cursor
    if (!hover.equals(before)) this.wake()
  }

  private hoverUnit(id: string | null): void {
    if (this.hoveredUnit === id) return
    this.hoveredUnit = id
    this.labels.setHovered(id)
    this.wake()
  }

  private click(at: { x: number; y: number }): void {
    const target = this.pick(at.x, at.y)
    if (target?.kind === 'unit') this.callbacks().onSelectUnit(target.id)
    else if (target?.kind === 'city') this.callbacks().onSelectCity(target.id)
    else this.callbacks().onDeselect()
  }

  private contextMenu(at: { x: number; y: number; clientX: number; clientY: number }): void {
    const model = this.model
    const target = this.pick(at.x, at.y)
    if (!model || target?.kind !== 'ground' || !target.open) return
    if (model.units.some((u) => hexKey(u.hex) === hexKey(target.hex))) return
    if (model.selectedUnitId) this.callbacks().onMoveUnit(model.selectedUnitId, target.hex)
    else this.callbacks().onGroundMenu(target.hex, { x: at.clientX, y: at.clientY })
  }

  /* --------------------------------------------------------- drawing */

  private readonly onMotionPreference = (): void => {
    this.controls.reducedMotion = this.still
    // A moment at which every pulse is well visible.
    if (this.still) this.uniforms.uTime.value = 1.3
    this.wake()
  }

  private readonly onLost = (e: Event): void => {
    e.preventDefault()
    this.lost = true
    this.onHealth('lost')
  }

  private readonly onRestored = (): void => {
    this.lost = false
    this.shadowView.x = Infinity
    this.dirty = this.cameraMoved = true
    this.onHealth('ok')
    this.wake()
  }

  private resize(): void {
    const { clientWidth, clientHeight } = this.container
    if (!clientWidth || !clientHeight) return
    this.pixelRatio = Math.min(window.devicePixelRatio, 2)
    this.slowFrames = 0
    this.renderer.setPixelRatio(this.pixelRatio)
    this.renderer.setSize(clientWidth, clientHeight, false)
    this.camera.resize(clientWidth, clientHeight)
    if (this.untouched && this.model) this.frameAll(true)
    this.cameraMoved = true
    // Resizing clears the canvas, so draw before the browser paints.
    if (this.model) this.draw(performance.now())
    this.wake()
  }

  /** Something changed: draw on the next frame rather than when the ambient timer comes round. */
  private wake(): void {
    clearTimeout(this.timer)
    this.timer = 0
    if (!this.raf && !document.hidden) this.raf = requestAnimationFrame(this.tick)
  }

  private readonly tick = (now: number): void => {
    this.raf = 0
    if (this.lost || document.hidden || !this.model) return
    const busy = this.draw(now)
    if (busy) {
      this.adaptResolution()
      this.wake()
      return
    }
    this.slowFrames = 0
    if (this.still) return
    const fps = !document.hasFocus() ? AMBIENT_FPS.unfocused : now - this.lastInput > RESTING_AFTER ? AMBIENT_FPS.resting : AMBIENT_FPS.focused
    this.timer = window.setTimeout(() => this.wake(), 1000 / fps - 6)
  }

  private frameTime = 16

  /** Returns whether the next frame should follow at once. */
  private draw(now: number): boolean {
    if (this.lost) return false
    const elapsed = now - this.last
    this.frameTime = elapsed
    this.last = now
    // After a pause the world continues where it was instead of leaping ahead.
    const seconds = clamp(elapsed / 1000, 0, 0.15)
    if (!this.still) this.uniforms.uTime.value += seconds

    const steered = this.controls.animate(seconds)
    const flown = this.camera.animate(seconds)
    if (steered) this.untouched = false
    const moved = steered || flown || this.cameraMoved
    this.cameraMoved = false
    const marching = this.pieces.animate(seconds)
    if (marching && this.model) {
      this.updateMarkers(this.model)
      this.labels.followPieces(this.pieces.byId)
    }
    const revealing = this.ground.animate(seconds, this.still)

    if (moved) this.followCamera()
    if (moved && this.ground.setDistance(this.camera.view.distance)) this.dirty = true
    this.aimSun(marching || revealing || this.dirty)
    this.dirty = false
    this.labels.position(this.camera, now, moved)
    this.renderer.info.reset()
    this.renderer.render(this.scene, this.camera.three)
    return moved || marching || revealing || this.controls.dragging || this.camera.moving || this.labels.pending
  }

  private followCamera(): void {
    const { x, z, distance } = this.camera.view
    this.uniforms.uPixel.value = this.camera.pixel
    this.ground.centerOn(x, z)
    this.clouds.centerOn(x, z)
    this.fog.near = distance * 1.2
    this.fog.far = distance * 3.4 + 24
    viewChannel.publish(this.camera.footprint())
  }

  /** Shadows are redrawn when something that casts one moved, or when the view leaves what they cover. */
  private aimSun(force: boolean): void {
    const { x, z, distance } = this.camera.view
    const s = this.shadowView
    const drift = Math.hypot(x - s.x, z - s.z)
    if (!force && drift < distance * 0.16 && Math.abs(Math.log(distance / s.distance)) < 0.12) return
    if (drift > distance * 0.08 || Math.abs(Math.log(distance / s.distance)) > 0.06) this.shadowView = { x, z, distance }
    const v = this.shadowView
    const reach = v.distance * 0.98 + 2
    const { sun } = this
    sun.target.position.set(v.x, 0, v.z - v.distance * 0.18)
    sun.position.copy(this.uniforms.uSun.value).multiplyScalar(reach + 20).add(sun.target.position)
    const cam = sun.shadow.camera
    cam.left = cam.bottom = -reach
    cam.right = cam.top = reach
    cam.near = 1
    cam.far = reach * 2 + 40
    cam.updateProjectionMatrix()
    sun.shadow.normalBias = 0.012 + reach * 0.0016
    sun.target.updateMatrixWorld()
    this.renderer.shadowMap.needsUpdate = true
  }

  /** Trades sharpness for smoothness when frames keep coming late while the map is moving. */
  private adaptResolution(): void {
    const floor = Math.min(1, window.devicePixelRatio)
    if (this.frameTime < 24 || this.frameTime > 400) this.slowFrames = Math.max(0, this.slowFrames - 1)
    else if (++this.slowFrames > 24 && this.pixelRatio > floor) {
      this.slowFrames = 0
      this.pixelRatio = Math.max(floor, this.pixelRatio - 0.25)
      this.renderer.setPixelRatio(this.pixelRatio)
    }
  }
}
