import type { EngineId } from '@shared/types'

/** Each engine's crest is what its figure carries or wears, drawn in a 24 x 24 box. */
export const CREST_PATHS: Record<EngineId, string> = {
  // The scholar's hat.
  claude: 'M2.5 17.2c2.6-1.5 4.4-2.2 5.6-2.6L12.4 3.6c.4-1 1.7-1.1 2.3-.2l1.5 2.5-1.3.6 1.3 8.2c1.5.5 3.3 1.2 5.3 2.5-2.7 1.7-6 2.6-9.5 2.6s-6.8-.9-9.5-2.6Z',
  // The engineer's hammer.
  codex: 'M4.2 3.8h12.3l4 3.2-4 3.2H14v10.3a1.5 1.5 0 0 1-1.5 1.5h-1a1.5 1.5 0 0 1-1.5-1.5V10.2H4.2a1 1 0 0 1-1-1V4.8a1 1 0 0 1 1-1Z',
  // The automaton's winding key.
  sim: 'M7 2.5a4.7 4.7 0 0 1 5 2.7 4.7 4.7 0 1 1 1.5 7.3V15h2.7v2.6h-2.7v3.9h-3V12.5A4.7 4.7 0 1 1 7 2.5Zm.2 3a1.8 1.8 0 1 0 0 3.6 1.8 1.8 0 0 0 0-3.6Zm9.6 0a1.8 1.8 0 1 0 0 3.6 1.8 1.8 0 0 0 0-3.6Z',
}

export const ENGINE_NAMES: Record<EngineId, string> = { claude: 'Claude Code', codex: 'Codex', sim: 'Simulator' }
