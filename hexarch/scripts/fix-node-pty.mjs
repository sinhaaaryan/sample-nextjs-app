/** Runs after npm install. node-pty is published with a spawn-helper that is not executable, so no terminal would start. */
import { chmodSync, existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const prebuilds = join(import.meta.dirname, '../node_modules/node-pty/prebuilds')
for (const dir of existsSync(prebuilds) ? readdirSync(prebuilds) : []) {
  const helper = join(prebuilds, dir, 'spawn-helper')
  if (existsSync(helper)) chmodSync(helper, 0o755)
}
