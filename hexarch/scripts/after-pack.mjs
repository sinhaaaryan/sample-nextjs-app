/** electron-builder's afterPack hook: runs on the finished bundle, before it is signed. */
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync } from 'node:fs'
import { builtinModules } from 'node:module'
import { join } from 'node:path'
import { extractFile, listPackage } from '@electron/asar'
import { Arch } from 'electron-builder'

export default async function afterPack({ appOutDir, arch, electronPlatformName, packager }) {
  if (electronPlatformName !== 'darwin') return
  const resources = join(appOutDir, `${packager.appInfo.productFilename}.app`, 'Contents/Resources')
  checkModules(join(resources, 'app.asar'))
  prepareTerminals(join(resources, 'app.asar.unpacked/node_modules/node-pty/prebuilds', `darwin-${Arch[arch]}`))
  if (process.platform === 'darwin' && !hasIdentity()) signAdHoc(packager.platformSpecificBuildOptions)
}

/** node_modules is an allow-list in electron-builder.yml, so a new dependency of the main process shows up here. */
function checkModules(asar) {
  const files = new Set(listPackage(asar).map((file) => file.replaceAll('\\', '/')))
  const needed = new Set()
  for (const file of files) {
    if (!/^\/out\/main\/.*\.js$/.test(file)) continue
    const source = extractFile(asar, file.slice(1)).toString('utf8')
    for (const [, specifier] of source.matchAll(/^(?:import|export)\b[^'"\n]*["']([^'"\n]+)["']|\bimport\(["']([^'"\n]+)["']\)/gm)) {
      if (!specifier || /^(\.|\/|node:)/.test(specifier)) continue
      const name = specifier.split('/').slice(0, specifier.startsWith('@') ? 2 : 1).join('/')
      if (name !== 'electron' && !builtinModules.includes(name)) needed.add(name)
    }
  }
  if (needed.size === 0) throw new Error('Found no imports in out/main. Has the bundle format changed?')
  const missing = [...needed].filter((name) => !files.has(`/node_modules/${name}/package.json`))
  if (missing.length > 0) throw new Error(`The main process needs ${missing.join(', ')}: add it to "files" in electron-builder.yml.`)
}

function prepareTerminals(dir) {
  for (const file of ['pty.node', 'spawn-helper']) {
    if (!existsSync(join(dir, file))) throw new Error(`Missing ${join(dir, file)}`)
  }
  // The npm package ships it without the executable bit.
  chmodSync(join(dir, 'spawn-helper'), 0o755)
}

function hasIdentity() {
  if (process.env.CSC_LINK || process.env.CSC_NAME) return true
  return execFileSync('security', ['find-identity', '-v', '-p', 'codesigning'], { encoding: 'utf8' }).includes('Developer ID Application')
}

/**
 * Without a certificate electron-builder would skip signing, and Apple silicon runs nothing unsigned. The
 * hardened runtime is off then: it refuses frameworks that do not share a team id, and ad-hoc has none.
 */
function signAdHoc(options) {
  console.log('  • no Developer ID certificate found, signing ad hoc')
  options.identity = '-'
  options.hardenedRuntime = false
}
