import type { PermissionMode } from '@anthropic-ai/claude-agent-sdk'
import type { Stance, StanceOption } from '@shared/types'

const MODES: Record<Stance, PermissionMode> = {
  plan: 'plan',
  ask: 'default',
  edits: 'acceptEdits',
  auto: 'auto',
  full: 'bypassPermissions',
}

export const modeOf = (stance: Stance): PermissionMode => MODES[stance]

export function stanceOf(mode: PermissionMode): Stance {
  // 'dontAsk' refuses instead of asking. No stance says that; 'ask' is the closest that promises no more freedom.
  return (Object.keys(MODES) as Stance[]).find((stance) => MODES[stance] === mode) ?? 'ask'
}

const DESCRIPTIONS: Record<Stance, string> = {
  plan: 'Reads and plans, changes nothing until you approve the plan',
  ask: 'Asks before edits and commands',
  edits: 'Edits files in the project freely, asks before other commands',
  auto: 'A safety check decides which actions need your approval',
  full: 'Never asks. Use only where nothing can be damaged',
}

/** `canBypass`: Claude Code refuses to run without permission checks as root outside a sandbox. */
export function stanceOptions({ autoMode, canBypass }: { autoMode: boolean; canBypass: boolean }): StanceOption[] {
  return (Object.keys(MODES) as Stance[]).map((id) => ({
    id,
    nativeName: MODES[id],
    description: DESCRIPTIONS[id],
    available: id === 'auto' ? autoMode : id === 'full' ? canBypass : true,
  }))
}
