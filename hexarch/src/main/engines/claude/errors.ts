import type { SDKAssistantMessageError, SDKResultMessage } from '@anthropic-ai/claude-agent-sdk'

export const INSTALL_COMMAND = 'curl -fsSL https://claude.ai/install.sh | bash'
export const LOGIN_COMMAND = 'claude auth login'
export const MISSING = `Claude Code is not installed, or not where Hexarch looks for it. Install it with: ${INSTALL_COMMAND}`

export const GONE = 'Claude Code no longer has this conversation on disk, so it cannot be resumed.'

const SIGN_IN = `Claude Code is not signed in, or the sign-in has expired. Run \`${LOGIN_COMMAND}\` in a terminal (or /login in Claude Code), then try again.`

const EXPLANATIONS: Partial<Record<SDKAssistantMessageError, string>> = {
  authentication_failed: SIGN_IN,
  oauth_org_not_allowed: `Your organization does not allow this account here. Sign in with another one: \`${LOGIN_COMMAND}\`.`,
  account_on_hold: 'This Claude account is on hold. Check it on claude.ai.',
  verification_required: 'This Claude account has to be verified first. Check it on claude.ai.',
  billing_error: 'Claude refused the request for billing reasons. Check the plan or credit balance of the account.',
  cloud_credential_error: 'The credentials of your cloud provider were refused. Refresh them, then try again.',
}

/** Claude Code's reason is kept, because it often names the detail that matters. */
export function describeApiError(kind: SDKAssistantMessageError | undefined, text: string): string {
  const detail = text.trim()
  const explanation = (kind && EXPLANATIONS[kind]) ?? (/\/login\b|invalid (x-)?api[- ]key|OAuth token has expired/i.test(detail) ? SIGN_IN : undefined)
  if (!explanation) return detail || 'Claude Code reported an error without saying which.'
  return detail ? `${explanation} (${detail})` : explanation
}

/** Why a turn failed, or undefined if it did not. `apiError` is what the turn already reported, if anything. */
export function resultError(result: SDKResultMessage, apiError?: string): string | undefined {
  if (result.subtype === 'success') return result.is_error ? (apiError ?? describeApiError(undefined, result.result)) : undefined
  const details = result.errors.filter((line) => !line.startsWith('[ede_diagnostic]')).join('\n').trim()
  switch (result.subtype) {
    case 'error_max_turns': return 'Stopped at the limit for the number of steps in a turn.'
    case 'error_max_budget_usd': return 'Stopped at the spending limit set for this session.'
    default: return apiError ?? describeApiError(undefined, details || 'Claude Code stopped with an error.')
  }
}

/** Makes sense of failures to start or run the process. */
export function describeCrash(error: unknown, stderr = ''): string {
  const text = [error instanceof Error ? error.message : error ? String(error) : '', stderr].join('\n')
  if (/unknown option/i.test(text)) return 'This version of Claude Code is too old for Hexarch. Run `claude update`, then try again.'
  if (/working directory does not exist/i.test(text)) return 'The project folder no longer exists.'
  if (/No conversation found/i.test(text)) return GONE
  if (/native binary (not found|at)/i.test(text)) return MISSING
  const message = text.trim().replace(/^Claude Code returned an error result: /, '')
  return message ? describeApiError(undefined, message) : 'Claude Code stopped unexpectedly.'
}
