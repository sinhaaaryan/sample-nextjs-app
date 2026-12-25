import { execFile } from 'node:child_process'
import { access, mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import type { CommandResult, RealmCommand } from '@shared/commands'
import type { Stance } from '@shared/types'
import { demoCities, type DemoCity } from './engines/sim/jobs'
import type { Env } from './shell-env'

const git = promisify(execFile)

interface DemoUnit {
  city: string
  stance: Stance
  /** Worded so that the simulated engine's own choice makes for a varied opening; see demo.test.ts. */
  order?: string
}

export const demoUnits: DemoUnit[] = [
  { city: 'lantern-api', stance: 'ask', order: 'Round checkout totals to whole cents' },
  { city: 'lantern-api', stance: 'plan', order: 'An unknown SKU turns the price into NaN. How should we handle it?' },
  { city: 'lantern-api', stance: 'edits', order: 'Review session expiry for security problems' },
  { city: 'tidewater', stance: 'full', order: 'Loading a CSV leaves the file open' },
  { city: 'tidewater', stance: 'edits', order: 'One stuck sensor skews the station mean' },
  { city: 'fieldnotes', stance: 'edits', order: 'The second note of a day overwrites the first' },
  { city: 'fieldnotes', stance: 'ask' },
]

const backlog = [
  { city: 'lantern-api', text: 'Log rejected sessions with a reason' },
  { city: 'fieldnotes', text: 'Print errors to stderr and exit with status 1' },
]

/** Founds the sample cities the first time the demo runs. Later runs keep whatever became of them. */
export async function seedDemo(options: {
  dataDir: string
  sandboxDir: string
  env: Env
  execute(command: RealmCommand): Promise<CommandResult>
  log(message: string): void
}): Promise<void> {
  const { dataDir, sandboxDir, env, execute, log } = options
  const marker = join(dataDir, 'demo-seeded')
  if (await exists(marker)) return

  const run = async (command: RealmCommand): Promise<{ cityId?: string }> => {
    const result = await execute(command)
    if (result.ok) return result.data
    log(`Demo: ${command.type} failed: ${result.error}`)
    return {}
  }

  await run({ type: 'settings.update', patch: { defaultEngine: 'sim' } })
  const cityIds = new Map<string, string>()
  for (const city of demoCities) {
    const path = join(sandboxDir, city.dir)
    await createProject(path, city, env, log)
    const { cityId } = await run({ type: 'city.found', path, name: city.name })
    if (cityId) cityIds.set(city.dir, cityId)
  }
  for (const { city, stance, order } of demoUnits) {
    const cityId = cityIds.get(city)
    if (cityId) await run({ type: 'unit.spawn', cityId, engine: 'sim', config: { stance }, order, via: 'text' })
  }
  for (const { city, text } of backlog) {
    const cityId = cityIds.get(city)
    if (cityId) await run({ type: 'backlog.add', cityId, text })
  }
  await writeFile(marker, '')
}

async function createProject(path: string, city: DemoCity, env: Env, log: (message: string) => void): Promise<void> {
  if (await exists(join(path, '.git'))) return
  for (const [file, text] of Object.entries(city.files)) {
    await mkdir(dirname(join(path, file)), { recursive: true })
    await writeFile(join(path, file), text)
  }
  const steps = [
    ['init', '--quiet', '--initial-branch=main'],
    // Local to these repositories, so that committing works for people without a git identity.
    ['config', 'user.name', 'Hexarch Demo'],
    ['config', 'user.email', 'demo@hexarch.invalid'],
    ['config', 'commit.gpgsign', 'false'],
    ['add', '--all'],
    ['commit', '--quiet', '--no-verify', '--message', 'First version'],
  ]
  try {
    for (const args of steps) await git('git', args, { cwd: path, env, timeout: 20_000 })
  } catch (error) {
    // Without git the demo still works, only without its git state.
    log(`Demo: git failed in ${path}: ${String(error)}`)
  }
}

const exists = (path: string): Promise<boolean> => access(path).then(() => true, () => false)
