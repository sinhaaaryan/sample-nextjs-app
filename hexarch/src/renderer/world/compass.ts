import { CanvasTexture, Mesh, MeshBasicMaterial, PlaneGeometry, SRGBColorSpace } from 'three'
import { knownDepth, SKETCH, type Disc } from './known'

const RADIUS = 4.6

/** The mapmaker's compass rose, inked on the blank parchment southwest of the known world. */
export class Compass {
  readonly mesh: Mesh<PlaneGeometry, MeshBasicMaterial>

  constructor() {
    const texture = new CanvasTexture(drawRose(512))
    texture.colorSpace = SRGBColorSpace
    texture.anisotropy = 4
    const material = new MeshBasicMaterial({ map: texture, transparent: true, depthWrite: false, opacity: 0.62 })
    this.mesh = new Mesh(new PlaneGeometry(RADIUS * 2, RADIUS * 2).rotateX(-Math.PI / 2), material)
    this.mesh.position.y = 0.03
    this.mesh.renderOrder = 1
  }

  /** Moves out of the way as the world grows. */
  settle(discs: readonly Disc[]): void {
    const middle = {
      x: discs.reduce((sum, d) => sum + d.x, 0) / discs.length,
      z: discs.reduce((sum, d) => sum + d.z, 0) / discs.length,
    }
    let reach = 0
    const at = (): [number, number] => [middle.x - reach * 0.82, middle.z + reach * 0.57]
    while (knownDepth(discs, ...at()) > -(RADIUS + SKETCH * 0.35)) reach += 1
    const [x, z] = at()
    this.mesh.position.set(x, this.mesh.position.y, z)
  }

  dispose(): void {
    this.mesh.geometry.dispose()
    this.mesh.material.map!.dispose()
    this.mesh.material.dispose()
  }
}

function drawRose(size: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = size
  const ctx = canvas.getContext('2d')!
  const ink = '#5f3f22'
  ctx.translate(size / 2, size / 2)
  ctx.scale(size / 2, size / 2)
  ctx.strokeStyle = ctx.fillStyle = ink

  const circle = (r: number, width: number): void => {
    ctx.lineWidth = width
    ctx.beginPath()
    ctx.arc(0, 0, r, 0, Math.PI * 2)
    ctx.stroke()
  }
  circle(0.66, 0.012)
  circle(0.62, 0.005)
  circle(0.3, 0.006)
  for (let i = 0; i < 72; i++) {
    ctx.save()
    ctx.rotate((i / 72) * Math.PI * 2)
    ctx.fillRect(-0.003, -0.66, 0.006, i % 6 ? 0.025 : 0.05)
    ctx.restore()
  }
  // Points: half inked, half paper, the cardinal ones last and longest.
  const point = (angle: number, length: number, width: number): void => {
    ctx.save()
    ctx.rotate(angle)
    for (const side of [-1, 1]) {
      ctx.beginPath()
      ctx.moveTo(0, 0)
      ctx.lineTo(side * width, -width)
      ctx.lineTo(0, -length)
      ctx.closePath()
      ctx.fillStyle = side < 0 ? ink : '#ecdcb4'
      ctx.fill()
      ctx.lineWidth = 0.008
      ctx.stroke()
    }
    ctx.restore()
  }
  for (let i = 0; i < 8; i++) point((i + 0.5) * (Math.PI / 4), 0.44, 0.045)
  for (let i = 0; i < 4; i++) point((i + 0.5) * (Math.PI / 2), 0.58, 0.075)
  for (let i = 0; i < 4; i++) point(i * (Math.PI / 2), 0.8, 0.1)
  ctx.fillStyle = ink
  ctx.font = '600 0.2px "Josefin Sans", Futura, serif'
  ctx.textAlign = 'center'
  ctx.fillText('N', 0, -0.84)
  return canvas
}
