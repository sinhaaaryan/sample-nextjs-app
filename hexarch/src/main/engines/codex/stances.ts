import type { Stance, StanceOption } from '@shared/types'
import type { ApprovalPolicy, ApprovalsReviewer, CodexConfig, CollaborationMode, ConfigRequirements, SandboxMode, SandboxPolicy } from './protocol'

interface Settings {
  approvalPolicy: ApprovalPolicy
  sandbox: SandboxMode
  approvalsReviewer: ApprovalsReviewer
}

const SETTINGS: Record<Stance, Settings> = {
  plan: { approvalPolicy: 'on-request', sandbox: 'read-only', approvalsReviewer: 'user' },
  ask: { approvalPolicy: 'untrusted', sandbox: 'workspace-write', approvalsReviewer: 'user' },
  edits: { approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: 'user' },
  auto: { approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: 'auto_review' },
  full: { approvalPolicy: 'never', sandbox: 'danger-full-access', approvalsReviewer: 'user' },
}

const DESCRIPTIONS: Record<Stance, string> = {
  plan: 'Reads and proposes a plan. Cannot change files.',
  ask: 'Asks before every edit and before commands that are not known to only read.',
  edits: 'Edits files and runs commands inside the project, sandboxed. Asks to go beyond that.',
  auto: "Like Edits, but Codex's own reviewer decides on requests to go beyond the sandbox.",
  full: 'Never asks and has no sandbox: full access to files and the network.',
}

/** What the connected Codex can do, as far as stances go. */
export interface StanceSupport {
  planMode: boolean
  autoReview: boolean
  requirements?: ConfigRequirements | null
}

export function describeStances(support: StanceSupport): StanceOption[] {
  return (Object.keys(SETTINGS) as Stance[]).map((id) => {
    const { approvalPolicy, sandbox, approvalsReviewer } = SETTINGS[id]
    const problem = whyUnavailable(id, support)
    const extra = id === 'plan' && support.planMode ? ' / plan mode' : approvalsReviewer === 'auto_review' ? ' / auto-review' : ''
    return {
      id,
      nativeName: `${approvalPolicy} / ${sandbox}${extra}`,
      description: problem ?? DESCRIPTIONS[id],
      available: !problem,
    }
  })
}

function whyUnavailable(stance: Stance, { autoReview, requirements }: StanceSupport): string | undefined {
  const { approvalPolicy, sandbox, approvalsReviewer } = SETTINGS[stance]
  if (approvalsReviewer === 'auto_review' && !autoReview) return 'This version of Codex has no automatic reviewer, or it is turned off.'
  const allowed = (list: unknown[] | null | undefined, value: string) => !list || list.includes(value)
  if (
    !allowed(requirements?.allowedApprovalPolicies, approvalPolicy) ||
    !allowed(requirements?.allowedSandboxModes, sandbox) ||
    !allowed(requirements?.allowedApprovalsReviewers, approvalsReviewer)
  ) {
    return "Your organization's Codex settings do not allow this."
  }
  return undefined
}

/** For opening a thread, where the sandbox is only given by name. */
export function threadSettings(stance: Stance): Settings {
  return SETTINGS[stance]
}

export interface TurnContext {
  model?: string
  effort?: string
  config: CodexConfig
  planMode: boolean
}

/** For turns and live changes. Everything is always sent, so nothing of an earlier stance remains. */
export function turnSettings(stance: Stance, { model, effort, config, planMode }: TurnContext) {
  const { approvalPolicy, sandbox, approvalsReviewer } = SETTINGS[stance]
  const collaborationMode: CollaborationMode | undefined =
    planMode && model
      ? { mode: stance === 'plan' ? 'plan' : 'default', settings: { model, reasoning_effort: effort ?? null, developer_instructions: null } }
      : undefined
  return {
    approvalPolicy,
    approvalsReviewer,
    sandboxPolicy: sandboxPolicy(sandbox, config),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(collaborationMode ? { collaborationMode } : {}),
  }
}

/** A policy replaces the configured one as a whole, so the user's extra roots and network setting are carried over. */
function sandboxPolicy(mode: SandboxMode, config: CodexConfig): SandboxPolicy {
  if (mode === 'danger-full-access') return { type: 'dangerFullAccess' }
  if (mode === 'read-only') return { type: 'readOnly', networkAccess: false }
  const own = config.sandbox_workspace_write
  return {
    type: 'workspaceWrite',
    writableRoots: own?.writable_roots ?? [],
    networkAccess: own?.network_access ?? false,
    excludeTmpdirEnvVar: own?.exclude_tmpdir_env_var ?? false,
    excludeSlashTmp: own?.exclude_slash_tmp ?? false,
  }
}

/** For versions without a plan mode of their own. */
export const PLAN_INSTRUCTION = 'Do not make any changes yet. Look into this and propose a plan first.'
