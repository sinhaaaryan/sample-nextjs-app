/** Marks of a surrounding Claude Code session. Passed on, they would make a unit act as part of it. */
const INHERITED = [
  'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_SSE_PORT',
  'CLAUDE_CODE_EXECPATH', 'CLAUDE_PID', 'CLAUDE_EFFORT',
]

export function terminalEnv(shell: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(shell).filter(([name]) => !INHERITED.includes(name)))
}

export function sessionEnv(shell: Record<string, string>): Record<string, string> {
  return {
    // Todo tools are off by default in SDK sessions; the app builds on them. The user's own setting wins.
    CLAUDE_CODE_ENABLE_TODO_TOOLS: '1',
    ...terminalEnv(shell),
    CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1',
  }
}

/** As root, Claude Code exits at startup when asked to allow skipping permission checks, except in a sandbox. */
export function canBypassPermissions(env: Record<string, string>): boolean {
  return process.getuid?.() !== 0 || env.IS_SANDBOX === '1'
}

/**
 * The SDK's functions for stored sessions run in this process and look for this variable here, while the
 * user may only have set it in their shell profile.
 */
export function shareConfigDir(env: Record<string, string>): void {
  if (env.CLAUDE_CONFIG_DIR) process.env.CLAUDE_CONFIG_DIR = env.CLAUDE_CONFIG_DIR
}
