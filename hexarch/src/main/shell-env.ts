import { spawn } from 'node:child_process'
import { constants } from 'node:fs'
import { access, readdir, stat } from 'node:fs/promises'
import { homedir, userInfo } from 'node:os'
import { basename, delimiter, isAbsolute, join } from 'node:path'

/**
 * An app started from Finder gets launchd's bare environment, where neither the user's PATH nor their
 * API settings exist. This reads the environment their login shell would give them.
 */

export type Env = Record<string, string>

const TIMEOUT_MS = 10_000

export interface ReadOptions {
  shell?: string
  base?: NodeJS.ProcessEnv
  timeoutMs?: number
  home?: string
  log(message: string): void
}

/** Never rejects: falls back to the app's own environment, with the usual install locations on the PATH. */
export async function readShellEnv(options: ReadOptions): Promise<Env> {
  const base = inheritedEnv(options.base ?? process.env)
  const home = options.home ?? homedir()
  let env = base
  try {
    env = cleanEnv(await runShell(options.shell ?? loginShell(base), base, options.timeoutMs ?? TIMEOUT_MS))
  } catch (error) {
    options.log(`Could not read the login shell's environment, using the app's own: ${String(error)}`)
  }
  const path = [...(env.PATH ?? '').split(delimiter), ...(await commonBinDirs(home))]
  return { ...env, HOME: env.HOME ?? home, PATH: [...new Set(path.filter(Boolean))].join(delimiter) }
}

/** Drops what belongs to this app or to the process that launched it. */
export function cleanEnv(env: NodeJS.ProcessEnv): Env {
  const out: Env = {}
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && !OURS.test(key)) out[key] = value
  }
  return out
}

const OURS = /^(ELECTRON_.*|npm_.*|NODE_ENV_ELECTRON_VITE|CLAUDECODE|_|SHLVL)$/

/**
 * CLAUDE_CODE_* mixes session state with settings such as CLAUDE_CODE_USE_BEDROCK. Dropping it before the
 * shell runs removes the session of a Claude Code that launched us; what a profile exports comes back.
 */
function inheritedEnv(env: NodeJS.ProcessEnv): Env {
  return Object.fromEntries(Object.entries(cleanEnv(env)).filter(([key]) => !key.startsWith('CLAUDE_CODE_')))
}

function loginShell(env: Env): string {
  return env.SHELL || userInfo().shell || (process.platform === 'darwin' ? '/bin/zsh' : '/bin/sh')
}

/** What to run so that `shell` starts as an interactive login shell and prints its environment as JSON. */
export function shellInvocation(shell: string, node: string, marker: string): string[] {
  const script = `process.stdout.write('${marker}' + JSON.stringify(process.env) + '${marker}')`
  const name = basename(shell)
  // Single quotes mean the same in every shell here; the script goes through double quotes.
  const command = `'${node.replaceAll("'", `'\\''`)}' -e "${script}"`
  // csh only accepts -l on its own.
  return name === 'tcsh' || name === 'csh' ? ['-ic', command] : ['-ilc', command]
}

/** Finds the environment between the markers, whatever a profile printed around it. */
export function parseMarked(output: string, marker: string): Env {
  const start = output.indexOf(marker)
  const end = output.indexOf(marker, start + marker.length)
  if (start < 0 || end < 0) throw new Error('the shell printed no environment')
  const parsed: unknown = JSON.parse(output.slice(start + marker.length, end))
  if (typeof parsed !== 'object' || parsed === null) throw new Error('the shell printed something else')
  return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
}

function runShell(shell: string, base: Env, timeoutMs: number): Promise<Env> {
  const marker = `__hexarch_${Math.random().toString(36).slice(2)}__`
  return new Promise((resolve, reject) => {
    // Its own process group: an interactive shell takes over the terminal it is started from otherwise,
    // and a profile that hangs can be killed together with whatever it started.
    const child = spawn(shell, shellInvocation(shell, process.execPath, marker), {
      detached: true,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...base, ELECTRON_RUN_AS_NODE: '1', ELECTRON_NO_ATTACH_CONSOLE: '1' },
    })
    let output = ''
    let settled = false
    const finish = (act: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.stdout.destroy()
      act()
    }
    const killGroup = (): void => {
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL')
      } catch {
        // Already gone.
      }
    }
    const timer = setTimeout(() => {
      killGroup()
      finish(() => reject(new Error(`${shell} took longer than ${timeoutMs} ms`)))
    }, timeoutMs)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      output += chunk
      // Do not wait for the exit: a profile can leave background jobs that hold the pipe open.
      if (output.split(marker).length < 3) return
      finish(() => {
        try {
          resolve(parseMarked(output, marker))
        } catch (error) {
          reject(error as Error)
        }
      })
    })
    child.on('error', (error) => finish(() => reject(error)))
    child.on('close', (code) => finish(() => reject(new Error(`${shell} exited with ${code} and printed no environment`))))
  })
}

/** Where installers put claude and codex, limited to directories that exist. */
export async function commonBinDirs(home: string): Promise<string[]> {
  const versioned = async (dir: string, tail: string): Promise<string[]> => {
    const names = await readdir(dir).catch(() => [])
    return names.sort((a, b) => b.localeCompare(a, undefined, { numeric: true })).map((name) => join(dir, name, tail))
  }
  const candidates = [
    join(home, '.local/bin'),
    join(home, '.claude/local'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    join(home, '.npm-global/bin'),
    join(home, '.volta/bin'),
    join(home, '.bun/bin'),
    join(home, 'Library/pnpm'),
    join(home, '.local/share/mise/shims'),
    join(home, '.asdf/shims'),
    join(home, 'n/bin'),
    ...(await versioned(join(home, '.nvm/versions/node'), 'bin')),
    ...(await versioned(join(home, '.local/share/fnm/node-versions'), 'installation/bin')),
    ...(await versioned(join(home, 'Library/Application Support/fnm/node-versions'), 'installation/bin')),
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  ]
  const exists = await Promise.all(candidates.map((dir) => stat(dir).then((s) => s.isDirectory(), () => false)))
  return candidates.filter((_, index) => exists[index])
}

/**
 * An override that does not work yields undefined rather than some other installation, so that the
 * problem shows up where the user can fix it.
 */
export async function findBinary(name: string, env: Env, override?: string): Promise<string | undefined> {
  const wanted = override?.trim()
  if (wanted) {
    const path = wanted.replace(/^~(?=\/|$)/, env.HOME ?? homedir())
    return isAbsolute(path) && (await isExecutable(path)) ? path : undefined
  }
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    if (isAbsolute(dir) && (await isExecutable(join(dir, name)))) return join(dir, name)
  }
  return undefined
}

async function isExecutable(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK)
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}
