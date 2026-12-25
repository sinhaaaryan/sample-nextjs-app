import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { EngineAdapter } from '@shared/engine'
import type { EngineStatus } from '@shared/types'
import { FeatureSource } from './features'
import { listThreads, readTurns } from './history'
import type { Account } from './protocol'
import { CodexServer, type CodexDeps } from './server'
import { CodexSession } from './session'
import { historyToTranscript } from './translate'

const VERSION_TIMEOUT_MS = 10_000
const INSTALL = 'npm install -g @openai/codex'

export function createCodexAdapter(deps: CodexDeps): EngineAdapter {
  const server = new CodexServer(deps)
  const source = new FeatureSource(server, deps.log)

  async function probe(): Promise<EngineStatus> {
    const status = { id: 'codex', name: 'Codex' } as const
    let path: string | undefined
    let version: string | undefined
    try {
      path = await deps.resolveBinary()
      if (!path) return { ...status, installed: false, signedIn: 'unknown', problem: 'Codex is not installed, or not on the PATH of your login shell.', fix: INSTALL }
      const { stdout } = await promisify(execFile)(path, ['--version'], { env: await deps.env(), timeout: VERSION_TIMEOUT_MS })
      version = /\d+\.\d+\.\d+\S*/.exec(stdout)?.[0] ?? stdout.trim()
    } catch (error) {
      return { ...status, installed: Boolean(path), ...(path ? { path } : {}), signedIn: 'unknown', problem: `Codex does not run: ${reason(error)}`, fix: INSTALL }
    }
    const found = { ...status, installed: true, version, path }
    try {
      const { account, requiresOpenaiAuth } = await server.request<{ account?: Account | null; requiresOpenaiAuth?: boolean }>('account/read', { refreshToken: false })
      // Other model providers bring their own credentials.
      if (account || requiresOpenaiAuth === false) return { ...found, signedIn: true }
      return { ...found, signedIn: false, problem: 'Codex is not signed in.', fix: 'codex login' }
    } catch (error) {
      return { ...found, signedIn: 'unknown', problem: `This version of Codex cannot be used by Hexarch: ${reason(error)}`, fix: INSTALL }
    }
  }

  return {
    id: 'codex',
    name: 'Codex',
    probe,
    open: (options, sink) => CodexSession.open(server, source, options, sink),
    features: (cwd) => source.features(cwd),
    listSessions: (cwd) => listThreads(server, cwd),
    readSession: async (sessionId, cwd) => historyToTranscript(await readTurns(server, sessionId), cwd),
    terminalCommand: async ({ sessionId }) => {
      const file = await deps.resolveBinary()
      if (!file) throw new Error(`Codex is not installed. Install it with: ${INSTALL}`)
      return { file, args: sessionId ? ['resume', sessionId] : [], env: await deps.env() }
    },
    dispose: () => server.dispose(),
  }
}

const reason = (error: unknown) => (error instanceof Error ? error.message : String(error))
