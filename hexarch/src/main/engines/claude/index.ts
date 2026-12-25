import { execFile } from 'node:child_process'
import type { EngineAdapter } from '@shared/engine'
import type { EngineFeatures, EngineStatus } from '@shared/types'
import { canBypassPermissions, sessionEnv, shareConfigDir, terminalEnv } from './env'
import { describeCrash, INSTALL_COMMAND, LOGIN_COMMAND, MISSING } from './errors'
import { buildFeatures, planLimits } from './features'
import { InputQueue, within } from './input'
import { realSdk, type ClaudeSdk } from './sdk'
import { ClaudeSession, type Launch } from './session'
import { isRecord } from './tools'

export interface ClaudeAdapterDeps {
  /** The user's own `claude`, or undefined when there is none. */
  resolveBinary(): Promise<string | undefined>
  /** The environment of the user's login shell. */
  env(): Promise<Record<string, string>>
  log(message: string): void
}

const FEATURES_TTL = 5 * 60_000
const PROBE_TIMEOUT = 15_000
const MAX_SESSIONS = 200

/** Output of a command, also when it fails: `auth status` reports being signed out through its exit code. */
function run(file: string, args: string[], env: Record<string, string>): Promise<{ stdout: string; failed: boolean }> {
  return new Promise((resolve) => {
    const child = execFile(file, args, { env, timeout: PROBE_TIMEOUT }, (error, stdout) => resolve({ stdout, failed: error !== null }))
    child.stdin?.end()
  })
}

function signedIn(stdout: string): boolean | 'unknown' {
  try {
    const status: unknown = JSON.parse(stdout)
    return isRecord(status) && typeof status.loggedIn === 'boolean' ? status.loggedIn : 'unknown'
  } catch {
    return 'unknown'
  }
}

export function createClaudeAdapter(deps: ClaudeAdapterDeps, sdk: ClaudeSdk = realSdk): EngineAdapter {
  const sessions = new Set<ClaudeSession>()
  const cache = new Map<string, { at: number; features: Promise<EngineFeatures> }>()

  async function launch(): Promise<Launch> {
    const [binary, shell] = await Promise.all([deps.resolveBinary(), deps.env()])
    if (!binary) throw new Error(MISSING)
    shareConfigDir(shell)
    return { binary, env: sessionEnv(shell) }
  }

  /** Asks a process that is never given a prompt, so nothing is spent and nothing is saved. */
  async function readFeatures(cwd: string): Promise<EngineFeatures> {
    const { binary, env } = await launch()
    const input = new InputQueue()
    const query = sdk.query({
      prompt: input,
      options: {
        cwd, env, pathToClaudeCodeExecutable: binary,
        settingSources: ['user', 'project', 'local'],
        persistSession: false,
        permissionMode: 'default',
        // Looking at the options for a new unit should not run hooks or start servers. A session lists the servers.
        settings: { disableAllHooks: true },
        settingsDelivery: 'argv',
        strictMcpConfig: true,
      },
    })
    const drained = (async () => { for await (const _ of query); })().catch(() => {})
    try {
      const init = await within(query.initializationResult(), 60_000, 'Claude Code did not answer in time.')
      const usage = await within(query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }), 10_000, 'timeout').catch(() => undefined)
      return buildFeatures({ ...init, limits: [...planLimits(usage?.rate_limits ?? null).values()], canBypass: canBypassPermissions(env) })
    } finally {
      input.end()
      query.close()
      await within(drained, 5_000, 'timeout').catch(() => {})
    }
  }

  return {
    id: 'claude',
    name: 'Claude Code',

    async probe(): Promise<EngineStatus> {
      const status: EngineStatus = { id: 'claude', name: 'Claude Code', installed: false, signedIn: 'unknown' }
      try {
        const [path, shell] = await Promise.all([deps.resolveBinary(), deps.env()])
        if (!path) return { ...status, problem: 'Claude Code is not installed, or not on your PATH.', fix: INSTALL_COMMAND }
        const env = terminalEnv(shell)
        const [version, auth] = await Promise.all([run(path, ['--version'], env), run(path, ['auth', 'status'], env)])
        const number = /\d+\.\d+\.\d+\S*/.exec(version.stdout)?.[0]
        if (!number) return { ...status, path, problem: `${path} does not run as Claude Code.`, fix: INSTALL_COMMAND }
        const found: EngineStatus = { ...status, installed: true, path, version: number, signedIn: signedIn(auth.stdout) }
        return found.signedIn === false ? { ...found, problem: 'Claude Code is not signed in.', fix: LOGIN_COMMAND } : found
      } catch (error) {
        return { ...status, problem: describeCrash(error) }
      }
    },

    async open(options, sink) {
      const session = new ClaudeSession(options, {
        sdk,
        launch,
        log: deps.log,
        onFeatures: (cwd, features) => cache.set(cwd, { at: Date.now(), features: Promise.resolve({ ...features, actions: [] }) }),
      }, (event) => {
        if (event.type === 'closed') sessions.delete(session)
        sink(event)
      })
      sessions.add(session)
      try {
        await session.start()
      } catch (error) {
        sessions.delete(session)
        throw error
      }
      return session
    },

    async features(cwd) {
      const cached = cache.get(cwd)
      if (cached && Date.now() - cached.at < FEATURES_TTL) return cached.features
      const features = readFeatures(cwd).catch((error: unknown) => {
        deps.log(`claude: could not read features: ${describeCrash(error)}`)
        // Old answers beat none, and a failure is not kept.
        if (cached) cache.set(cwd, cached)
        else cache.delete(cwd)
        return cached?.features ?? buildFeatures({ models: [], commands: [], agents: [], canBypass: canBypassPermissions({}) })
      })
      cache.set(cwd, { at: Date.now(), features })
      return features
    },

    async listSessions(cwd) {
      shareConfigDir(await deps.env())
      const found = await sdk.listSessions({ dir: cwd, limit: MAX_SESSIONS, includeWorktrees: false })
      return found.map((session) => ({
        engine: 'claude',
        sessionId: session.sessionId,
        title: session.customTitle ?? session.summary,
        updatedAt: session.lastModified,
        branch: session.gitBranch,
        cwd: session.cwd,
      }))
    },

    async readSession(sessionId, cwd) {
      shareConfigDir(await deps.env())
      return (await sdk.history(sessionId, cwd)).items
    },

    async terminalCommand({ sessionId, cwd }) {
      const [file, shell] = await Promise.all([deps.resolveBinary(), deps.env()])
      if (!file) throw new Error(MISSING)
      shareConfigDir(shell)
      // One that was given an id but no message yet cannot be resumed, only begun.
      const begun = sessionId && (await sdk.getSessionInfo(sessionId, { dir: cwd }).catch(() => true))
      return { file, args: sessionId ? [begun ? '--resume' : '--session-id', sessionId] : [], env: terminalEnv(shell) }
    },

    async dispose() {
      await Promise.all([...sessions].map((session) => session.close()))
      cache.clear()
    },
  }
}
