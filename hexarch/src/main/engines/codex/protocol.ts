/**
 * The part of the `codex app-server` protocol this adapter uses, written down loosely on purpose: users run
 * other Codex versions, so fields that a version may lack are optional and enums stay open (`| (string & {})`).
 * The full types come from `codex app-server generate-ts --experimental`.
 */

type Open<T extends string> = T | (string & {})
export type RequestId = string | number
export type Json = unknown

/* ------------------------------------------------------------- settings */

export type ApprovalPolicy = Open<'untrusted' | 'on-request' | 'never'>
export type SandboxMode = Open<'read-only' | 'workspace-write' | 'danger-full-access'>
export type ApprovalsReviewer = Open<'user' | 'auto_review'>

export type SandboxPolicy =
  | { type: 'dangerFullAccess' }
  | { type: 'readOnly'; networkAccess: boolean }
  | {
      type: 'workspaceWrite'
      writableRoots: string[]
      networkAccess: boolean
      excludeTmpdirEnvVar: boolean
      excludeSlashTmp: boolean
    }

export interface CollaborationMode {
  mode: 'plan' | 'default'
  settings: { model: string; reasoning_effort: string | null; developer_instructions: string | null }
}

export interface CodexConfig {
  model?: string | null
  model_provider?: string | null
  mcp_servers?: Record<string, { enabled?: boolean } | undefined> | null
  sandbox_workspace_write?: {
    writable_roots?: string[]
    network_access?: boolean
    exclude_tmpdir_env_var?: boolean
    exclude_slash_tmp?: boolean
  } | null
}

export interface ConfigRequirements {
  allowedApprovalPolicies?: unknown[] | null
  allowedSandboxModes?: string[] | null
  allowedApprovalsReviewers?: string[] | null
}

/* -------------------------------------------------------------- threads */

export interface Thread {
  id: string
  preview?: string
  name?: string | null
  cwd?: string
  updatedAt?: number
  createdAt?: number
  /** 'legacy' threads cannot be reverted. */
  historyMode?: Open<'legacy' | 'paginated'>
  parentThreadId?: string | null
  agentNickname?: string | null
  agentRole?: string | null
  gitInfo?: { branch?: string | null } | null
  status?: { type: Open<'notLoaded' | 'idle' | 'systemError' | 'active'> }
  turns?: Turn[]
}

export interface ThreadOpened {
  thread: Thread
  model?: string
  reasoningEffort?: string | null
}

export interface TurnError {
  message?: string
  codexErrorInfo?: string | Record<string, unknown> | null
  additionalDetails?: string | null
}

export interface Turn {
  id: string
  items?: ThreadItem[]
  status?: Open<'completed' | 'interrupted' | 'failed' | 'inProgress'>
  error?: TurnError | null
  /** Seconds. */
  startedAt?: number | null
  completedAt?: number | null
  durationMs?: number | null
}

export type UserInput =
  | { type: 'text'; text: string; text_elements: [] }
  | { type: 'image'; url?: string }
  | { type: 'localImage'; path: string }
  | { type: 'skill' | 'mention'; name: string; path: string }

/* ---------------------------------------------------------------- items */

type ItemStatus = Open<'inProgress' | 'completed' | 'failed' | 'declined'>

export interface FileUpdateChange {
  path: string
  kind: { type: Open<'add' | 'delete' | 'update'>; move_path?: string | null }
  /** Whole file content for add and delete, unified hunks for update. */
  diff: string
}

export type ItemPayload =
  | { type: 'userMessage'; id: string; clientId?: string | null; content?: UserInput[] }
  | {
      type: 'agentMessage'
      id: string
      text?: string
      delivery?: Open<'async'> | null
      questions?: { title: string; options?: string[] | null }[] | null
    }
  | { type: 'plan'; id: string; text?: string }
  | { type: 'reasoning'; id: string; summary?: string[]; content?: string[] }
  | {
      type: 'commandExecution'
      id: string
      command: string
      cwd?: string
      source?: Open<'agent' | 'userShell'>
      status?: ItemStatus
      commandActions?: { type: Open<'read' | 'listFiles' | 'search' | 'unknown'>; name?: string; query?: string | null; path?: string | null }[]
      aggregatedOutput?: string | null
      exitCode?: number | null
      durationMs?: number | null
    }
  | { type: 'fileChange'; id: string; changes?: FileUpdateChange[]; status?: ItemStatus }
  | {
      type: 'mcpToolCall'
      id: string
      server: string
      tool: string
      status?: ItemStatus
      arguments?: Json
      result?: { content?: Json[]; structuredContent?: Json } | null
      error?: { message?: string } | null
      durationMs?: number | null
    }
  | {
      type: 'dynamicToolCall'
      id: string
      tool: string
      namespace?: string | null
      arguments?: Json
      status?: ItemStatus
      contentItems?: { type: string; text?: string }[] | null
      durationMs?: number | null
    }
  | {
      type: 'collabAgentToolCall'
      id: string
      tool: Open<'spawnAgent' | 'sendInput' | 'resumeAgent' | 'wait' | 'closeAgent'>
      status?: ItemStatus
      receiverThreadIds?: string[]
      prompt?: string | null
      agentsStates?: Record<string, { status: AgentStatus; message?: string | null } | undefined>
    }
  | {
      type: 'subAgentActivity'
      id: string
      kind: Open<'started' | 'interacted' | 'interrupted' | 'completed'>
      agentThreadId: string
      agentPath?: string
    }
  | {
      type: 'webSearch'
      id: string
      query?: string
      action?: { type: string; query?: string | null; queries?: string[] | null; url?: string | null; pattern?: string | null } | null
    }
  | { type: 'imageView'; id: string; path: string }
  | { type: 'imageGeneration'; id: string; status?: string; revisedPrompt?: string | null; savedPath?: string }
  | { type: 'sleep'; id: string; durationMs?: number }
  | { type: 'hookPrompt'; id: string; fragments?: { text: string }[] }
  | { type: 'enteredReviewMode' | 'exitedReviewMode'; id: string; review?: string }
  | { type: 'contextCompaction'; id: string }

export type AgentStatus = Open<'pendingInit' | 'running' | 'interrupted' | 'completed' | 'errored' | 'shutdown' | 'notFound'>

/** Milliseconds. An item type this adapter does not know reaches the translation layer as is and is skipped there. */
export type ThreadItem = ItemPayload & { startedAtMs?: number | null; completedAtMs?: number | null }

/* -------------------------------------------------------- notifications */

export interface TokenBreakdown {
  totalTokens: number
  inputTokens: number
  cachedInputTokens: number
  outputTokens: number
}

interface OnThread { threadId: string }
interface OnItem extends OnThread { itemId: string }

export interface AutoReview extends OnThread {
  turnId: string
  reviewId: string
  targetItemId?: string | null
  startedAtMs?: number
  completedAtMs?: number
  decisionSource?: string
  review: { status: Open<'approved' | 'denied' | 'timedOut' | 'aborted'>; riskLevel?: string | null; userAuthorization?: string | null; rationale?: string | null }
  /** Which fields there are depends on the type. */
  action: {
    type: Open<'command' | 'execve' | 'writeStdin' | 'applyPatch' | 'networkAccess' | 'mcpToolCall' | 'requestPermissions'>
    command?: string
    cwd?: string
    program?: string
    argv?: string[]
    stdin?: string
    files?: string[]
    target?: string
    host?: string
    server?: string
    toolName?: string
    permissions?: RequestedPermissions
  }
}

export interface Goal { objective: string; status: Open<'active' | 'paused' | 'blocked' | 'usageLimited' | 'budgetLimited' | 'complete'> }

export interface RateLimitWindow { usedPercent: number; windowDurationMins?: number | null; resetsAt?: number | null }
export interface RateLimits { limitId?: string | null; limitName?: string | null; primary?: RateLimitWindow | null; secondary?: RateLimitWindow | null }

/** Method name -> params, for the notifications that are handled. */
export interface Notifications {
  'turn/started': OnThread & { turn: Turn }
  'turn/completed': OnThread & { turn: Turn }
  'item/started': OnThread & { item: ThreadItem }
  'item/completed': OnThread & { item: ThreadItem }
  'item/agentMessage/delta': OnItem & { delta: string }
  'item/plan/delta': OnItem & { delta: string }
  'item/reasoning/summaryTextDelta': OnItem & { delta: string }
  'item/reasoning/summaryPartAdded': OnItem & { summaryIndex: number }
  'item/reasoning/textDelta': OnItem & { delta: string }
  'item/commandExecution/outputDelta': OnItem & { delta: string }
  'item/fileChange/patchUpdated': OnItem & { changes: FileUpdateChange[] }
  'item/mcpToolCall/progress': OnItem & { message: string }
  'item/autoApprovalReview/completed': AutoReview
  'turn/plan/updated': OnThread & { plan: { step: string; status: Open<'pending' | 'inProgress' | 'completed'> }[] }
  'thread/tokenUsage/updated': OnThread & { tokenUsage: { total: TokenBreakdown; last: TokenBreakdown; modelContextWindow?: number | null } }
  'thread/goal/updated': OnThread & { goal: Goal }
  'thread/goal/cleared': OnThread
  'thread/settings/updated': OnThread & { threadSettings: { model?: string; effort?: string | null } }
  'thread/archived': OnThread
  'thread/deleted': OnThread
  'thread/closed': OnThread
  'thread/started': { thread: Thread }
  'model/rerouted': OnThread & { fromModel: string; toModel: string }
  'hook/completed': OnThread & { run: { eventName?: string; status: string; statusMessage?: string | null; entries?: { text: string }[] } }
  'mcpServer/startupStatus/updated': { threadId?: string | null; name: string; status: Open<'starting' | 'ready' | 'failed' | 'cancelled'>; error?: string | null }
  'mcpServer/oauthLogin/completed': { name: string; success: boolean; error?: string }
  'account/login/completed': { success: boolean; error?: string | null }
  'account/updated': object
  'account/rateLimits/updated': { rateLimits: RateLimits }
  'skills/changed': object
  error: OnThread & { error: TurnError; willRetry?: boolean }
  warning: { threadId?: string | null; message: string }
  guardianWarning: { threadId?: string | null; message: string }
  'serverRequest/resolved': OnThread & { requestId: RequestId }
}

export type Notification = { [M in keyof Notifications]: { method: M; params: Notifications[M] } }[keyof Notifications]

/* ------------------------------------------------------ server requests */

export type CommandDecision =
  | Open<'accept' | 'acceptForSession' | 'decline' | 'cancel'>
  | { acceptWithExecpolicyAmendment: { execpolicy_amendment: string[] } }
  | { applyNetworkPolicyAmendment: { network_policy_amendment: NetworkAmendment } }

export interface NetworkAmendment { host: string; action: Open<'allow' | 'deny'> }

export interface SpecialPath { kind: Open<'root' | 'minimal' | 'project_roots' | 'tmpdir' | 'slash_tmp' | 'unknown'>; path?: string; subpath?: string | null }
export interface FileSystemPermissions {
  read?: string[] | null
  write?: string[] | null
  entries?: { path: { type: string; path?: string; pattern?: string; value?: SpecialPath }; access: string }[]
}
export interface RequestedPermissions {
  network?: { enabled?: boolean | null } | null
  fileSystem?: FileSystemPermissions | null
}

export interface ServerRequests {
  'item/commandExecution/requestApproval': OnItem & {
    kind?: Open<'command' | 'humanCommand' | 'writeStdin'>
    /** Set when the first approval of a command was not the last, for example `sandbox-retry:…`. */
    approvalId?: string | null
    reason?: string | null
    networkApprovalContext?: { host: string; protocol?: string } | null
    command?: string | null
    cwd?: string | null
    additionalPermissions?: RequestedPermissions | null
    proposedExecpolicyAmendment?: string[] | null
    proposedNetworkPolicyAmendments?: NetworkAmendment[] | null
    availableDecisions?: CommandDecision[] | null
  }
  'item/fileChange/requestApproval': OnItem & { reason?: string | null; grantRoot?: string | null }
  'item/permissions/requestApproval': OnItem & { cwd?: string; reason?: string | null; permissions: RequestedPermissions }
  'item/tool/requestUserInput': OnItem & {
    questions: {
      id: string
      header?: string
      question: string
      isOther?: boolean
      isSecret?: boolean
      options?: { label: string; description?: string }[] | null
    }[]
  }
  'mcpServer/elicitation/request': OnThread & {
    serverName: string
    mode: Open<'form' | 'url'>
    message?: string
    url?: string
    requestedSchema?: Json
    _meta?: {
      codex_approval_kind?: string
      persist?: string | string[]
      tool_name?: string
      tool_description?: string
      tool_params?: Json
    } | null
  }
}

export type ServerRequest = { [M in keyof ServerRequests]: { method: M; params: ServerRequests[M] } }[keyof ServerRequests]

/* ------------------------------------------------------------ responses */

export interface Model {
  id: string
  model?: string
  displayName?: string
  description?: string
  hidden?: boolean
  isDefault?: boolean
  supportedReasoningEfforts?: { reasoningEffort: string }[]
  defaultReasoningEffort?: string
  serviceTiers?: { id: string; name: string; description?: string }[]
}

export interface Skill {
  name: string
  description?: string
  shortDescription?: string
  interface?: { shortDescription?: string } | null
  enabled?: boolean
}

export interface McpStatus {
  name: string
  runtimeStatus?: Open<'notStarted' | 'starting' | 'connected' | 'authenticationRequired' | 'failed' | 'cancelled' | 'disabled'> | null
  authStatus?: Open<'notLoggedIn' | 'oAuth' | 'unsupported'>
  tools?: Record<string, unknown>
  toolsError?: string | null
}

export interface Account {
  type: Open<'apiKey' | 'chatgpt' | 'amazonBedrock'>
  email?: string | null
  planType?: string | null
}

export interface Page<T> { data: T[]; nextCursor?: string | null }
