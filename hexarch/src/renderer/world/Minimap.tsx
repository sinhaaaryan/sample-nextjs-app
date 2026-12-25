import { hexToWorld, worldToHex } from '@shared/hex'
import { useEffect, useMemo, useRef, type MouseEvent } from 'react'
import { knownDepth, knownDiscs, type Disc } from './known'
import { bannerColor, ENGINE_COLORS, hexToRgb, LOOK, NEEDS } from './palette'
import { ClaimedTerrain, terrainFor, type TerrainHex } from './terrain'
import { territory } from './territory'
import type { MinimapProps, WorldModel } from './types'
import { viewChannel } from './viewChannel'

type Rgb = [number, number, number]

const INK = {
  deep: hexToRgb('#2a6384'), shallow: hexToRgb('#6bb5b3'), grass: hexToRgb('#8aa552'), plains: hexToRgb('#d3b974'), desert: hexToRgb('#e6cb92'),
  forest: hexToRgb('#587a43'), hills: hexToRgb('#a08f5c'), mountain: hexToRgb('#8d7b6c'), snow: hexToRgb('#efeae0'), paper: hexToRgb('#dcc690'),
}

function colorOf(t: TerrainHex): Rgb {
  if (t.relief === 'water') return t.depth > 0 ? INK.deep : INK.shallow
  if (t.relief === 'mountain') return INK.mountain
  if (t.relief === 'hills') return INK.hills
  return t.forest ? INK.forest : INK[t.ground]
}

/** The world rectangle shown, padded to the shape of the minimap. */
interface Frame {
  x0: number
  z0: number
  /** Pixels per world unit. */
  scale: number
}

function fit(discs: readonly Disc[], width: number, height: number): Frame {
  const x0 = Math.min(...discs.map((d) => d.x - d.radius))
  const x1 = Math.max(...discs.map((d) => d.x + d.radius))
  const z0 = Math.min(...discs.map((d) => d.z - d.radius))
  const z1 = Math.max(...discs.map((d) => d.z + d.radius))
  const scale = Math.min(width / (x1 - x0), height / (z1 - z0))
  return { scale, x0: (x0 + x1 - width / scale) / 2, z0: (z0 + z1 - height / scale) / 2 }
}

function paintLand(model: WorldModel, discs: readonly Disc[], frame: Frame, width: number, height: number): HTMLCanvasElement {
  const ratio = Math.min(window.devicePixelRatio, 2)
  const canvas = document.createElement('canvas')
  canvas.width = Math.round(width * ratio)
  canvas.height = Math.round(height * ratio)
  // Painted once and kept: in GPU memory it would come back blank after a graphics reset.
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!
  const terrain = new ClaimedTerrain(terrainFor(model.seed), model.cities.map((c) => c.hex), model.units.map((u) => u.hex))
  const owners = territory(model.cities)
  const image = ctx.createImageData(canvas.width, canvas.height)
  const cache = new Map<string, Rgb>()
  for (let py = 0; py < canvas.height; py++) {
    for (let px = 0; px < canvas.width; px++) {
      const x = frame.x0 + (px + 0.5) / ratio / frame.scale
      const z = frame.z0 + (py + 0.5) / ratio / frame.scale
      const hex = worldToHex(x, z)
      const key = `${hex.q},${hex.r}`
      let color = cache.get(key)
      if (!color) {
        color = colorOf(terrain.at(hex))
        const owner = owners.get(key)
        if (owner) {
          const banner = hexToRgb(bannerColor(model.cities[owner.city]!.color))
          color = color.map((c, i) => c * 0.5 + banner[i]! * 0.5) as Rgb
        }
        cache.set(key, color)
      }
      const veil = 1 - Math.max(0, Math.min(1, knownDepth(discs, x, z) / 1.5 + 0.5))
      const at = (py * canvas.width + px) * 4
      for (let i = 0; i < 3; i++) image.data[at + i] = color[i]! * (1 - veil) + INK.paper[i]! * veil
      image.data[at + 3] = 255
    }
  }
  ctx.putImageData(image, 0, 0)
  return canvas
}

export function Minimap({ model, width, height, onJump }: MinimapProps) {
  const ref = useRef<HTMLCanvasElement>(null)
  const geography = JSON.stringify([model.seed, model.cities.map((c) => [c.hex, c.color, c.size]), model.units.map((u) => u.hex)])
  const base = useMemo(() => {
    const discs = knownDiscs(model.cities.map((c) => c.hex), model.units.map((u) => u.hex))
    const frame = fit(discs, width, height)
    return { frame, land: paintLand(model, discs, frame, width, height) }
    // The land only depends on what `geography` spells out, not on every status change in the model.
  }, [geography, width, height])

  useEffect(() => {
    const canvas = ref.current!
    const ctx = canvas.getContext('2d')!
    const ratio = Math.min(window.devicePixelRatio, 2)
    canvas.width = Math.round(width * ratio)
    canvas.height = Math.round(height * ratio)
    const { frame, land } = base
    const to = (p: { x: number; z: number }): [number, number] => [(p.x - frame.x0) * frame.scale, (p.z - frame.z0) * frame.scale]

    const draw = (): void => {
      ctx.setTransform(1, 0, 0, 1, 0, 0)
      ctx.drawImage(land, 0, 0)
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0)
      for (const c of model.cities) {
        const [x, y] = to(hexToWorld(c.hex))
        const r = 2 + c.size * 0.5
        ctx.fillStyle = '#fff6df'
        ctx.fillRect(x - r - 1, y - r - 1, r * 2 + 2, r * 2 + 2)
        ctx.fillStyle = bannerColor(c.color)
        ctx.fillRect(x - r, y - r, r * 2, r * 2)
      }
      const rank = (u: WorldModel['units'][number]): number => (u.loop?.weight === 'blocking' ? 2 : u.loop?.weight === 'attention' ? 1 : 0)
      for (const u of [...model.units].sort((a, b) => rank(a) - rank(b))) {
        const [x, y] = to(hexToWorld(u.hex))
        const urgent = rank(u)
        ctx.beginPath()
        ctx.arc(x, y, urgent === 2 ? 3.6 : urgent === 1 ? 2.4 : 1.7, 0, Math.PI * 2)
        ctx.fillStyle = urgent === 2 ? NEEDS : urgent === 1 ? LOOK : ENGINE_COLORS[u.engine]
        ctx.fill()
        ctx.lineWidth = urgent === 2 ? 1.4 : 0.7
        ctx.strokeStyle = u.id === model.selectedUnitId ? '#fff6df' : 'rgb(20 14 6 / 0.85)'
        ctx.stroke()
      }
      const view = viewChannel.get()
      if (view.length) {
        ctx.beginPath()
        view.forEach((p, i) => (i ? ctx.lineTo(...to(p)) : ctx.moveTo(...to(p))))
        ctx.closePath()
        ctx.lineWidth = 2.6
        ctx.strokeStyle = 'rgb(20 14 6 / 0.5)'
        ctx.stroke()
        ctx.lineWidth = 1.2
        ctx.strokeStyle = '#fff6df'
        ctx.stroke()
      }
    }
    draw()
    canvas.addEventListener('contextrestored', draw)
    let queued = 0
    const unsubscribe = viewChannel.subscribe(() => {
      queued ||= requestAnimationFrame(() => {
        queued = 0
        draw()
      })
    })
    return () => {
      unsubscribe()
      canvas.removeEventListener('contextrestored', draw)
      cancelAnimationFrame(queued)
    }
  }, [base, model, width, height])

  const jump = (e: MouseEvent<HTMLCanvasElement>): void => {
    const box = e.currentTarget.getBoundingClientRect()
    const x = base.frame.x0 + ((e.clientX - box.left) / box.width) * (width / base.frame.scale)
    const z = base.frame.z0 + ((e.clientY - box.top) / box.height) * (height / base.frame.scale)
    onJump(worldToHex(x, z))
  }

  return (
    <canvas
      ref={ref}
      style={{ width, height, display: 'block', cursor: 'pointer' }}
      role="img"
      aria-label={`Minimap with ${model.cities.length} cities and ${model.units.length} units`}
      onClick={jump}
    />
  )
}
