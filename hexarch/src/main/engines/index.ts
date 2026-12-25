import type { EngineAdapter } from '@shared/engine'
import type { Settings } from '@shared/types'
import { findBinary, type Env } from '../shell-env'
import { createClaudeAdapter } from './claude'
import { createCodexAdapter } from './codex'
import { createSimAdapter } from './sim'

export interface EngineOptions {
  env(): Promise<Env>
  /** Undefined until the realm has loaded them. */
  settings(): Settings | undefined
  log(message: string): void
}

export function createEngines({ env, settings, log }: EngineOptions): EngineAdapter[] {
  const deps = (name: string, override: 'claudePath' | 'codexPath') => ({
    env,
    resolveBinary: async () => findBinary(name, await env(), settings()?.[override]),
    log: (message: string) => log(`[${name}] ${message}`),
  })
  return [createClaudeAdapter(deps('claude', 'claudePath')), createCodexAdapter(deps('codex', 'codexPath'))]
}

/** Demo mode has only the simulated engine, so trying it out can never spend anyone's tokens. */
export function createDemoEngines(sandboxDir: string, pace: number): EngineAdapter[] {
  return [createSimAdapter({ sandboxDir, pace })]
}
