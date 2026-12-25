/**
 * Draws the app icon and writes resources/icon.svg and resources/icon.png (1024 px, which electron-builder
 * turns into an .icns). Run with: npx electron scripts/make-icon.mjs
 */
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { app, BrowserWindow } from 'electron'

const SIZE = 1024
const CENTER = SIZE / 2

/** Pointy-top, like the map. */
function hexagon(radius, x = CENTER, y = CENTER) {
  const points = Array.from({ length: 6 }, (_, i) => {
    const angle = (Math.PI / 3) * i - Math.PI / 2
    return `${(x + radius * Math.cos(angle)).toFixed(1)},${(y + radius * Math.sin(angle)).toFixed(1)}`
  })
  return `M${points.join('L')}Z`
}

// Six tiles around a seventh. The seventh is the open loop: the one that is lit.
const tile = 104
const ring = Array.from({ length: 6 }, (_, i) => {
  const angle = (Math.PI / 3) * i
  const distance = tile * Math.sqrt(3)
  return hexagon(tile - 9, CENTER + distance * Math.cos(angle), CENTER + distance * Math.sin(angle))
})

const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}" viewBox="0 0 ${SIZE} ${SIZE}">
  <defs>
    <linearGradient id="night" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#1c2b38"/><stop offset="1" stop-color="#090e14"/>
    </linearGradient>
    <linearGradient id="brass" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#f6dfa0"/><stop offset=".45" stop-color="#c9963f"/><stop offset="1" stop-color="#7d5520"/>
    </linearGradient>
    <linearGradient id="slate" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#2d4353"/><stop offset="1" stop-color="#1a2935"/>
    </linearGradient>
    <radialGradient id="glow">
      <stop offset="0" stop-color="#f3c766" stop-opacity=".5"/><stop offset="1" stop-color="#f3c766" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect x="100" y="100" width="824" height="824" rx="186" fill="url(#night)"/>
  <rect x="103" y="103" width="818" height="818" rx="183" fill="none" stroke="#ffffff" stroke-opacity=".09" stroke-width="6"/>
  <path d="${hexagon(338)}" fill="none" stroke="url(#brass)" stroke-width="38" stroke-linejoin="round"/>
  ${ring.map((d) => `<path d="${d}" fill="url(#slate)" stroke="#48657a" stroke-opacity=".55" stroke-width="4" stroke-linejoin="round"/>`).join('\n  ')}
  <circle cx="${CENTER}" cy="${CENTER}" r="230" fill="url(#glow)"/>
  <path d="${hexagon(tile - 5)}" fill="url(#brass)" stroke="#fbeec4" stroke-opacity=".7" stroke-width="5" stroke-linejoin="round"/>
</svg>
`

const resources = join(import.meta.dirname, '../resources')
app.commandLine.appendSwitch('force-device-scale-factor', '1')
// Not a top-level await: Electron only becomes ready once this module has finished loading.
app.whenReady().then(draw).then(() => app.exit(0), (error) => {
  console.error(error)
  app.exit(1)
})

async function draw() {
  const window = new BrowserWindow({ width: SIZE, height: SIZE, show: false, frame: false, transparent: true, webPreferences: { offscreen: true } })
  await window.loadURL(`data:text/html,${encodeURIComponent(`<style>html,body{margin:0;background:transparent}svg{display:block}</style>${svg}`)}`)
  await new Promise((resolve) => setTimeout(resolve, 500))
  const image = await window.webContents.capturePage()
  const { width, height } = image.getSize()
  if (width !== SIZE || height !== SIZE) throw new Error(`Rendered at ${width}x${height}`)
  await writeFile(join(resources, 'icon.svg'), svg)
  await writeFile(join(resources, 'icon.png'), image.toPNG())
}
