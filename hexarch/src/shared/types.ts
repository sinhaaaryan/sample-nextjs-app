/**
 * The domain model. Everything crossing a process or module boundary is defined here.
 *
 * Strategy-game vocabulary, mapped once so it stays consistent:
 *   City    = a project directory
 *   Unit    = a coding agent with a persistent identity, whichever engine drives it
 *   Escort  = a subagent spawned by a unit
 *   Engine  = the coding agent behind a unit (Claude Code, Codex, ...). Swappable per unit.
 *   Stance  = how much a unit may do without asking
 *   Loop    = something left open that needs the user
 *   Turn    = a user-paced review cycle; it can end once the loops that need the user are handled
 */

export type EngineId = 'claude' | 'codex' | 'sim'

export interface Hex {
  q: number
  r: number
}

/* ---------------------------------------------------------------- units */

/**
 * plan   read-only, proposes a plan
 * ask    asks before edits and commands
 * edits  edits files freely inside the project; other commands ask, or run confined to the engine's sandbox
 * auto   engine's own reviewer decides what needs asking
 * full   never asks (no sandbox)
 */
export type Stance = 'plan' | 'ask' | 'edits' | 'auto' | 'full'

export type UnitStatus =
  | 'dormant' // no live engine process; wakes on the next order
  | 'starting'
  | 'idle'
  | 'working'
  | 'waiting' // blocked on a PendingRequest
  | 'failed'

export interface Usage {
  inputTokens: number
  outputTokens: number
  cachedTokens: number
  /** Undefined when the engine does not report money (for example a Codex plan login). */
  costUsd?: number
}

export interface ContextGauge {
  used: number
  window: number
}

export interface Todo {
  id: string
  text: string
  status: 'pending' | 'active' | 'done'
}

export interface Escort {
  id: string
  name: string
  task: string
  status: 'working' | 'done' | 'failed' | 'stopped'
  activity?: string
  tokens?: number
  startedAt: number
  endedAt?: number
}

export interface QueuedOrder {
  id: string
  text: string
  images?: ImageInput[]
  createdAt: number
}

/** One stretch of a unit's life on one engine session. The last entry is the current one. */
export interface EngineTenure {
  engine: EngineId
  sessionId?: string
  startedAt: number
  endedAt?: number
  /** Transcript item id that was last when this tenure ended; a swap back only briefs what came after. */
  lastItemId?: string
}

export interface UnitConfig {
  /** Undefined means the engine's own default. */
  model?: string
  effort?: string
  stance: Stance
}

export interface Unit {
  id: string
  name: string
  engine: EngineId
  cityId: string
  hex: Hex
  status: UnitStatus
  /** Short present-tense line: "Running npm test". Empty when idle. */
  activity: string
  /** What the user most recently asked for, shortened. */
  objective: string
  config: UnitConfig
  tenures: EngineTenure[]
  /** Where the unit works. Differs from the city path when it has its own worktree. */
  cwd: string
  worktree?: { path: string; branch: string; baseBranch: string }
  usage: Usage
  context?: ContextGauge
  todos: Todo[]
  escorts: Escort[]
  queue: QueuedOrder[]
  requests: PendingRequest[]
  /** The engine's own terminal has the session. Orders wait until it closes. */
  inTerminal?: boolean
  /** Follow-up the engine suggests, if any. */
  suggestion?: string
  createdAt: number
  lastActivityAt: number
  error?: string
}

/* --------------------------------------------------------------- cities */

export interface GitState {
  branch: string
  ahead: number
  behind: number
  changedFiles: number
  insertions: number
  deletions: number
}

export interface City {
  id: string
  name: string
  path: string
  hex: Hex
  /** Stable index into the renderer's banner palette. */
  color: number
  /** Undefined when the directory is not a git repository. */
  git?: GitState
  trackedFiles?: number
  /** Orders waiting for a free unit; dispatched when a turn ends. */
  backlog: QueuedOrder[]
  foundedAt: number
  /** Set when the directory is gone. */
  missing?: boolean
}

/* ------------------------------------------------------------- requests */

export type ToolKind = 'command' | 'edit' | 'read' | 'search' | 'web' | 'mcp' | 'agent' | 'other'

export interface FileDiff {
  path: string
  /** Unified diff hunks, without the file header. */
  patch: string
  status: 'added' | 'modified' | 'deleted' | 'renamed'
  insertions: number
  deletions: number
}

export interface RequestOption {
  id: string
  label: string
  description?: string
  role: 'allow' | 'allow-always' | 'deny' | 'other'
}

export interface Question {
  id: string
  header?: string
  text: string
  multiSelect: boolean
  options: { label: string; description?: string; preview?: string }[]
  /** Free text is accepted as well as, or instead of, an option. */
  allowText: boolean
  secret?: boolean
}

interface RequestBase {
  id: string
  createdAt: number
  /** Set when a subagent is asking. */
  escortId?: string
  /**
   * The agent is not held up by this and it stays open when the turn ends, like "implement this plan?".
   * A new order goes ahead and replaces it; the engine then reports it as resolved.
   */
  standing?: boolean
}

export type PendingRequest =
  | (RequestBase & {
      kind: 'permission'
      title: string
      reason?: string
      tool: {
        name: string
        kind: ToolKind
        command?: string
        cwd?: string
        diffs?: FileDiff[]
        input?: unknown
        /** What the command or diff alone would not tell: "Replaces a file too large to show", "Runs outside the sandbox". */
        warnings?: string[]
      }
      options: RequestOption[]
    })
  | (RequestBase & { kind: 'question'; title: string; questions: Question[] })
  | (RequestBase & { kind: 'plan'; title: string; plan: string; options: RequestOption[] })
  | (RequestBase & {
      kind: 'form'
      title: string
      message: string
      /** JSON Schema, object with primitive properties. */
      schema?: Record<string, unknown>
      url?: string
    })

export interface RequestResponse {
  /** For permission and plan requests. For forms: 'accept' | 'decline'. */
  optionId?: string
  /** Guidance sent along, for example why something was denied. */
  message?: string
  /** For questions: question id -> chosen labels and/or free text. For forms: field -> value. */
  answers?: Record<string, string[] | string | number | boolean>
}

/* ---------------------------------------------------------------- loops */

export type LoopKind =
  | 'permission'
  | 'question'
  | 'plan'
  | 'form'
  | 'error' // turn failed, engine crashed, sign-in needed
  | 'reply' // finished by asking the user something in prose
  | 'unfinished' // stopped with todos still open
  | 'report' // finished; the result has not been looked at
  | 'stalled' // working, but silent for too long
  | 'changes' // uncommitted work left behind

/** blocking: an agent is stopped until you act. attention: needs a look. housekeeping: never blocks a turn. */
export type LoopWeight = 'blocking' | 'attention' | 'housekeeping'

export type LoopSnooze = { until: number } | { untilTurn: number }

export interface Loop {
  id: string
  /** Same key = same loop; used to deduplicate and to close it when its cause goes away. */
  key: string
  kind: LoopKind
  weight: LoopWeight
  cityId: string
  unitId?: string
  requestId?: string
  title: string
  /** What the user needs to decide on, in at most a few sentences. */
  detail: string
  openedAt: number
  openedTurn: number
  state: 'open' | 'snoozed' | 'closed'
  snooze?: LoopSnooze
  closedAt?: number
  resolution?: { how: 'answered' | 'ordered' | 'acknowledged' | 'committed' | 'resolved' | 'dismissed'; by: 'you' | 'agent'; note?: string }
}

export interface TurnRecord {
  number: number
  startedAt: number
  endedAt?: number
  loopsOpened: number
  loopsClosed: number
  ordersGiven: number
  tokens: number
  costUsd: number
  /** Loops still open when the turn was ended anyway. */
  carriedOver: number
}

/* ----------------------------------------------------------- transcript */

interface ItemBase {
  id: string
  at: number
  /** Set on items produced by a subagent. */
  escortId?: string
}

export type TranscriptItem =
  | (ItemBase & { type: 'user'; text: string; images?: ImageInput[]; via: OrderSource })
  | (ItemBase & { type: 'assistant'; text: string; streaming?: boolean })
  | (ItemBase & { type: 'thinking'; text: string; streaming?: boolean })
  | (ItemBase & {
      type: 'tool'
      name: string
      kind: ToolKind
      /** One line: the command, the file path, the query. */
      title: string
      status: 'running' | 'done' | 'failed' | 'denied'
      input?: unknown
      output?: string
      diffs?: FileDiff[]
      exitCode?: number
      durationMs?: number
    })
  | (ItemBase & { type: 'plan'; text: string })
  | (ItemBase & { type: 'notice'; level: 'info' | 'warning' | 'error'; text: string })
  | (ItemBase & { type: 'handoff'; from: EngineId; to: EngineId; brief: string })
  | (ItemBase & { type: 'compaction'; text?: string })
  | (ItemBase & { type: 'turn-end'; outcome: TurnOutcome; durationMs?: number; costUsd?: number; tokens?: number })

export type TurnOutcome = 'completed' | 'interrupted' | 'error'

export type OrderSource = 'text' | 'voice' | 'backlog' | 'queue' | 'history'

export type TranscriptOp =
  | { op: 'upsert'; item: TranscriptItem }
  | { op: 'append'; itemId: string; field: 'text' | 'output'; text: string }
  | { op: 'reset'; items: TranscriptItem[] }

export interface ImageInput {
  mediaType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'
  /** Base64, no data: prefix. */
  data: string
  name?: string
}

/* ------------------------------------------------------------- features */

export interface ModelOption {
  id: string
  name: string
  description?: string
  efforts?: string[]
  isDefault?: boolean
}

export interface StanceOption {
  id: Stance
  /** The engine's own name for it: "acceptEdits", "on-request / workspace-write". */
  nativeName: string
  description: string
  available: boolean
}

export interface CommandOption {
  /** Shown and matched, including its sigil: "/review", "$changelog". */
  name: string
  description: string
  argumentHint?: string
}

export type ActionIcon =
  | 'compact' | 'fork' | 'review' | 'rewind' | 'shell' | 'plug' | 'background' | 'stop' | 'gauge'
  | 'goal' | 'rename' | 'export' | 'refresh' | 'account' | 'memory' | 'settings' | 'archive' | 'spark'

export interface ActionArg {
  name: string
  label: string
  /**
   * 'checkpoint' offers the unit's earlier user messages; its value is a transcript item id.
   * 'secret' is masked, and never logged or stored.
   */
  type: 'text' | 'longtext' | 'secret' | 'select' | 'boolean' | 'checkpoint'
  options?: { value: string; label: string }[]
  required?: boolean
  placeholder?: string
}

/**
 * Anything an engine can do beyond taking orders. The HUD renders these generically, which is what
 * keeps engines interchangeable without reducing them to their common subset.
 */
export interface ActionDescriptor {
  id: string
  label: string
  /** One word for the button, when the label is longer than that. */
  short?: string
  description: string
  icon: ActionIcon
  args?: ActionArg[]
  /** Asks for confirmation first. */
  danger?: boolean
  needsIdle?: boolean
}

export interface ActionResult {
  /** One line for a toast. */
  message?: string
  /** Longer output, shown in a panel. */
  markdown?: string
  /** The realm places a new unit on this session. */
  forkedSessionId?: string
  /** The conversation was cut back; the realm drops transcript items after this one (and it too). */
  rewoundToItemId?: string
}

export interface McpServerInfo {
  name: string
  status: 'connected' | 'pending' | 'failed' | 'needs-auth' | 'disabled'
  tools?: number
  error?: string
}

export interface EngineFeatures {
  models: ModelOption[]
  stances: StanceOption[]
  commands: CommandOption[]
  actions: ActionDescriptor[]
  agents: { name: string; description: string }[]
  mcpServers: McpServerInfo[]
  account?: { label: string; plan?: string }
  limits?: { label: string; usedPercent: number; resetsAt?: number }[]
}

export interface EngineStatus {
  id: EngineId
  name: string
  installed: boolean
  version?: string
  path?: string
  /** 'unknown' when it cannot be determined without spending tokens. */
  signedIn: boolean | 'unknown'
  /** Why it cannot be used, or how to fix it. */
  problem?: string
  /** Command the user can run to install or sign in. */
  fix?: string
}

export interface PastSession {
  engine: EngineId
  sessionId: string
  title: string
  updatedAt: number
  branch?: string
  cwd?: string
  /** Set when a unit already holds this session. */
  unitId?: string
}

/* ------------------------------------------------------------- snapshot */

export interface Settings {
  defaultEngine: EngineId
  defaultStance: Stance
  /** Minutes of silence before a working unit counts as stalled. */
  stallMinutes: number
  /** Overrides for binaries that cannot be found on the login shell's PATH. */
  claudePath?: string
  codexPath?: string
  notifications: boolean
  voice: {
    /** Read a loop aloud when it comes into focus. */
    speakLoops: boolean
    voiceName?: string
    rate: number
    /** transformers.js model id. */
    model: string
    /** How long an understood order stays cancellable before it is sent. */
    readBackMs: number
  }
}

export interface RealmSnapshot {
  seed: number
  turn: TurnRecord
  cities: City[]
  units: Unit[]
  /** Open and snoozed loops, most pressing first. */
  loops: Loop[]
  engines: EngineStatus[]
  settings: Settings
  /** Since the realm was founded. */
  totals: { tokens: number; costUsd: number; loopsClosed: number; ordersGiven: number }
  /** True when running the built-in demo with simulated agents. */
  demo: boolean
}
