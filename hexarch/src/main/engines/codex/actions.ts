import type { ActionDescriptor, ActionResult, McpServerInfo } from '@shared/types'
import type { BaseFeatures, FeatureSource } from './features'
import { unwrapShell } from './format'
import { readTurns } from './history'
import type { AutoReview, Page, Turn } from './protocol'
import { SLOW_MS } from './server'
import type { CodexSession } from './session'
import { describeReviewed, userItemId } from './translate'

/** Followed by the id of the review, so that the user never allows anything but what was shown. */
const OVERRULE = 'approve-denied:'

type Args = Record<string, string | boolean>

interface Action extends ActionDescriptor {
  /** Methods the connected version needs to have. */
  uses: string[]
  run(session: CodexSession, args: Args, source: FeatureSource): Promise<ActionResult>
}

interface Situation {
  session: CodexSession
  base: BaseFeatures
  mcpServers: McpServerInfo[]
}

/** What can be done in the present situation. Everything not offered here is refused by runAction. */
export async function describeActions(session: CodexSession, base: BaseFeatures, mcpServers: McpServerInfo[]): Promise<ActionDescriptor[]> {
  const out: ActionDescriptor[] = []
  for (const { uses, run: _run, ...descriptor } of actions({ session, base, mcpServers })) {
    const supported = await Promise.all(uses.map((method) => session.server.supports(method)))
    if (supported.every(Boolean)) out.push(descriptor)
  }
  return out
}

export async function runAction(session: CodexSession, source: FeatureSource, id: string, args: Args): Promise<ActionResult> {
  const base = await source.base(session.cwd)
  const action = actions({ session, base, mcpServers: [] }, true).find((candidate) => candidate.id === id)
  if (!action) {
    throw new Error(id.startsWith(OVERRULE) ? 'This is no longer the last thing that was blocked. Look at what is offered now.' : 'Codex does not offer this right now.')
  }
  for (const method of action.uses) if (!(await session.server.supports(method))) throw new Error(`This version of Codex does not support "${action.label}".`)
  if (action.needsIdle && session.busy) throw new Error('Wait until the current turn has ended, or stop it first.')
  for (const { name, label, required } of action.args ?? []) if (required && !text(args, name)) throw new Error(`${label} is missing.`)
  return action.run(session, args, source)
}

/** The commands offered next to skills. Returns false if the text is not one of them. */
export async function runSlashCommand(session: CodexSession, input: string): Promise<boolean> {
  const [, name, rest = ''] = /^\/(compact|review|goal)(?:\s+([\s\S]*))?$/.exec(input.trim()) ?? []
  if (!name) return false
  const supported = (method: string) => session.server.supports(method)
  if (session.busy && name !== 'goal') throw new Error(`/${name} has to wait until the current turn has ended.`)
  if (name === 'compact' && (await supported('thread/compact/start'))) await compact(session)
  else if (name === 'review' && (await supported('review/start'))) await review(session, rest.trim() ? { type: 'custom', instructions: rest.trim() } : { type: 'uncommittedChanges' })
  else if (name === 'goal' && rest.trim() && (await supported('thread/goal/set'))) {
    if (rest.trim() !== 'clear') await setGoal(session, { objective: rest.trim(), status: 'active' })
    else {
      if (!session.goal) session.notice('info', 'There is no goal to clear.')
      await session.call('thread/goal/clear')
    }
    if (rest.trim() === 'clear' || session.planning) session.emptyTurn()
  } else return false
  return true
}

function actions({ session, base, mcpServers }: Situation, all = false): Action[] {
  const { goal, denied } = session
  const list: (Action | false | undefined)[] = [
    {
      id: 'compact',
      label: 'Compact',
      description: 'Summarize the conversation to free up context.',
      icon: 'compact',
      needsIdle: true,
      uses: ['thread/compact/start'],
      run: async (target) => {
        await compact(target)
        return {}
      },
    },
    {
      id: 'review',
      label: 'Review code', short: 'Review',
      description: "Codex's reviewer looks for problems in a set of changes.",
      icon: 'review',
      needsIdle: true,
      args: [
        {
          name: 'target',
          label: 'What to review',
          type: 'select',
          required: true,
          options: [
            { value: 'uncommitted', label: 'Uncommitted changes' },
            { value: 'branch', label: 'Changes against a branch' },
            { value: 'commit', label: 'A commit' },
            { value: 'custom', label: 'Something else' },
          ],
        },
        { name: 'detail', label: 'Branch, commit or instructions', type: 'text', placeholder: 'main, a commit id, or what to look at' },
      ],
      uses: ['review/start'],
      run: async (target, args) => {
        await review(target, reviewTarget(text(args, 'target'), text(args, 'detail')))
        return {}
      },
    },
    {
      id: 'fork',
      label: 'Fork',
      description: 'Continue this conversation in a second unit, from here or from before an earlier message.',
      icon: 'fork',
      args: [{ name: 'checkpoint', label: 'Before message', type: 'checkpoint' }],
      uses: ['thread/fork'],
      run: async (target, args) => {
        const checkpoint = text(args, 'checkpoint')
        const beforeTurnId = checkpoint ? (await findTurn(target, checkpoint)).turn.id : undefined
        const { thread } = await target.call<{ thread: { id: string } }>('thread/fork', { excludeTurns: true, ...(beforeTurnId ? { beforeTurnId } : {}) }, SLOW_MS)
        // The new unit opens it by itself.
        await target.server.request('thread/unsubscribe', { threadId: thread.id }).catch(() => {})
        return { forkedSessionId: thread.id }
      },
    },
    // Threads recorded by older versions cannot be cut back.
    session.historyMode === 'paginated' && {
      id: 'rewind',
      label: 'Rewind',
      description: 'Drop a message and everything after it from the conversation. Files stay as they are.',
      icon: 'rewind',
      danger: true,
      needsIdle: true,
      args: [{ name: 'checkpoint', label: 'Back to before', type: 'checkpoint', required: true }],
      uses: ['thread/revert', 'thread/turns/list'],
      run: async (target, args) => {
        const { turn, firstItem } = await findTurn(target, text(args, 'checkpoint'))
        await target.call('thread/revert', { beforeTurnId: turn.id }, SLOW_MS)
        return { message: 'The conversation was cut back. Files were not changed.', rewoundToItemId: firstItem }
      },
    },
    {
      id: 'shell',
      label: 'Run a command', short: 'Shell',
      description: 'Runs in your shell, outside the sandbox. The agent sees the output.',
      icon: 'shell',
      args: [{ name: 'command', label: 'Command', type: 'text', required: true, placeholder: 'npm test' }],
      uses: ['thread/shellCommand'],
      run: async (target, args) => {
        await target.call('thread/shellCommand', { command: text(args, 'command') })
        return {}
      },
    },
    {
      id: 'goal-set',
      label: goal ? 'Change goal' : 'Set a goal',
      description: 'Codex keeps starting turns by itself until the goal is reached.',
      icon: 'goal',
      args: [{ name: 'objective', label: 'Goal', type: 'longtext', required: true, placeholder: 'All tests pass on Node 24' }],
      uses: ['thread/goal/set'],
      run: async (target, args) => {
        await setGoal(target, { objective: text(args, 'objective'), status: 'active' })
        return { message: 'Goal set.' }
      },
    },
    Boolean(goal?.startsWith('active ')) && {
      id: 'goal-pause',
      label: 'Pause goal',
      description: goal ?? '',
      icon: 'goal',
      uses: ['thread/goal/set'],
      run: async (target) => {
        await setGoal(target, { status: 'paused' })
        return { message: 'Goal paused.' }
      },
    },
    Boolean(goal && !/^(active|complete) /.test(goal)) && {
      id: 'goal-resume',
      label: 'Resume goal',
      description: goal ?? '',
      icon: 'goal',
      uses: ['thread/goal/set'],
      run: async (target) => {
        await setGoal(target, { status: 'active' })
        return { message: 'Goal resumed.' }
      },
    },
    Boolean(goal) && {
      id: 'goal-clear',
      label: 'Clear goal',
      description: goal ?? '',
      icon: 'goal',
      uses: ['thread/goal/clear'],
      run: async (target) => {
        await target.call('thread/goal/clear')
        return { message: 'Goal cleared.' }
      },
    },
    denied && {
      id: `${OVERRULE}${denied.reviewId}`,
      label: 'Allow what was blocked', short: 'Overrule',
      description: `Lets the agent do this once, although the auto-review blocked it: ${describeReviewed(denied.action, session.cwd)}`,
      icon: 'review',
      danger: true,
      uses: ['thread/approveGuardianDeniedAction'],
      run: async (target) => {
        await target.server.request('thread/approveGuardianDeniedAction', { threadId: denied.threadId, event: reviewEvent(denied) })
        if (target.denied === denied) target.denied = undefined
        return { message: 'The agent may do this once. Tell it to try again.' }
      },
    },
    {
      id: 'terminals',
      label: 'Background commands', short: 'Running',
      description: 'Lists commands that are still running.',
      icon: 'background',
      uses: ['thread/backgroundTerminals/list'],
      run: async (target) => {
        const { data } = await target.call<Page<{ command: string; cwd?: string }>>('thread/backgroundTerminals/list')
        if (!data.length) return { message: 'No commands are running in the background.' }
        return { markdown: data.map(({ command, cwd }) => `- \`${unwrapShell(command)}\`${cwd ? ` in ${cwd}` : ''}`).join('\n') }
      },
    },
    {
      id: 'terminals-stop',
      label: 'Stop background commands', short: 'Stop all',
      description: 'Ends every command this session left running.',
      icon: 'stop',
      uses: ['thread/backgroundTerminals/clean'],
      run: async (target) => {
        await target.call('thread/backgroundTerminals/clean')
        return { message: 'Background commands stopped.' }
      },
    },
    {
      id: 'rename',
      label: 'Rename session', short: 'Title',
      description: 'The name shown in the list of Codex sessions.',
      icon: 'rename',
      args: [{ name: 'name', label: 'Name', type: 'text', required: true }],
      uses: ['thread/name/set'],
      run: async (target, args) => {
        await target.call('thread/name/set', { name: text(args, 'name') })
        return { message: 'Session renamed.' }
      },
    },
    {
      id: 'archive',
      label: 'Archive session', short: 'Archive',
      description: 'Ends this session and hides it from the list of Codex sessions.',
      icon: 'archive',
      danger: true,
      needsIdle: true,
      uses: ['thread/archive'],
      run: async (target) => {
        await target.call('thread/archive')
        return { message: 'Session archived.' }
      },
    },
    {
      id: 'mcp-reload',
      label: 'Reload MCP servers', short: 'Reload',
      description: 'Reads the MCP configuration again and reconnects.',
      icon: 'refresh',
      uses: ['config/mcpServer/reload'],
      run: async (target, _args, source) => {
        await target.server.request('config/mcpServer/reload', undefined, SLOW_MS)
        source.invalidate()
        return { message: 'MCP servers reloaded.' }
      },
    },
    (all || mcpServers.some(({ status }) => status === 'needs-auth')) && {
      id: 'mcp-login',
      label: 'Sign in to an MCP server', short: 'MCP login',
      description: 'Opens the sign-in page of a server that needs it.',
      icon: 'plug',
      args: [
        {
          name: 'server',
          label: 'Server',
          type: 'select',
          required: true,
          options: mcpServers.filter(({ status }) => status === 'needs-auth').map(({ name }) => ({ value: name, label: name })),
        },
      ],
      uses: ['mcpServer/oauth/login'],
      run: async (target, args) => {
        const name = text(args, 'server')
        const { authorizationUrl } = await target.call<{ authorizationUrl: string }>('mcpServer/oauth/login', { name })
        return { markdown: `[Sign in to ${name}](${authorizationUrl})` }
      },
    },
    base.skills.length > 0 && {
      id: 'skill-toggle',
      label: 'Turn a skill on or off', short: 'Skills',
      description: 'Changes your Codex settings, for all sessions.',
      icon: 'spark',
      args: [
        {
          name: 'skill',
          label: 'Skill',
          type: 'select',
          required: true,
          options: base.skills.map(({ name, enabled }) => ({ value: name, label: `${name} (${enabled === false ? 'off' : 'on'})` })),
        },
      ],
      uses: ['skills/config/write'],
      run: async (target, args, source) => {
        const name = text(args, 'skill')
        const enabled = base.skills.find((skill) => skill.name === name)?.enabled === false
        await target.server.request('skills/config/write', { name, enabled })
        source.invalidate()
        return { message: `${name} is now ${enabled ? 'on' : 'off'}.` }
      },
    },
    {
      id: 'sign-in',
      label: base.account ? 'Switch account' : 'Sign in',
      description: 'Sign in to Codex with ChatGPT or an API key.',
      icon: 'account',
      args: [
        {
          name: 'method',
          label: 'How',
          type: 'select',
          required: true,
          options: [
            { value: 'chatgpt', label: 'ChatGPT, in this browser' },
            { value: 'chatgptDeviceCode', label: 'ChatGPT, with a code on another device' },
            { value: 'apiKey', label: 'API key' },
          ],
        },
        { name: 'apiKey', label: 'API key', type: 'secret', placeholder: 'Only for signing in with an API key' },
      ],
      uses: ['account/login/start'],
      run: signIn,
    },
    base.account && {
      id: 'sign-out',
      label: 'Sign out',
      description: 'Signs Codex out on this computer, for all sessions.',
      icon: 'account',
      danger: true,
      uses: ['account/logout'],
      run: async (target, _args, source) => {
        await target.server.request('account/logout')
        source.invalidate()
        return { message: 'Signed out of Codex.' }
      },
    },
  ]
  return list.filter((action): action is Action => Boolean(action))
}

const text = (args: Args, name: string) => String(args[name] ?? '').trim()

const compact = (session: CodexSession) => session.call('thread/compact/start')

type ReviewTarget = { type: 'uncommittedChanges' } | { type: 'baseBranch'; branch: string } | { type: 'commit'; sha: string } | { type: 'custom'; instructions: string }

function reviewTarget(kind: string, detail: string): ReviewTarget {
  if (kind === 'uncommitted') return { type: 'uncommittedChanges' }
  if (!detail) throw new Error(kind === 'branch' ? 'Which branch?' : kind === 'commit' ? 'Which commit?' : 'Say what to review.')
  if (kind === 'branch') return { type: 'baseBranch', branch: detail }
  return kind === 'commit' ? { type: 'commit', sha: detail } : { type: 'custom', instructions: detail }
}

async function review(session: CodexSession, target: ReviewTarget): Promise<void> {
  await session.applySettings()
  const { turn } = await session.call<{ turn: Turn }>('review/start', { target, delivery: 'inline' }, SLOW_MS)
  session.beginTurn(turn.id)
}

async function setGoal(session: CodexSession, change: { objective?: string; status: 'active' | 'paused' }): Promise<void> {
  // The turns it starts by itself have to run with the settings of now.
  if (change.status === 'active') await session.applySettings()
  await session.call('thread/goal/set', { ...change, origin: 'user' })
  if (change.status === 'active' && session.planning) session.notice('info', 'Codex does not work towards a goal in plan mode. It begins after its first turn in another stance.')
}

/** The turn a user message belongs to, with the id of the first message in it. */
async function findTurn(session: CodexSession, itemId: string): Promise<{ turn: Turn; firstItem: string }> {
  for (const turn of await readTurns(session.server, session.sessionId)) {
    const ids = (turn.items ?? []).flatMap((item) => (item.type === 'userMessage' ? [userItemId(item)] : []))
    if (ids.includes(itemId)) return { turn, firstItem: ids[0] ?? itemId }
  }
  throw new Error('That message is not part of this Codex session.')
}

async function signIn(session: CodexSession, args: Args, source: FeatureSource): Promise<ActionResult> {
  const type = text(args, 'method')
  const apiKey = text(args, 'apiKey')
  if (type === 'apiKey' && !apiKey) throw new Error('API key is missing.')
  const login = await session.server.request<{ type: string; authUrl?: string; verificationUrl?: string; userCode?: string }>('account/login/start', type === 'apiKey' ? { type, apiKey } : { type })
  source.invalidate()
  if (login.authUrl) return { markdown: `[Sign in with ChatGPT](${login.authUrl})` }
  if (login.verificationUrl) return { markdown: `Open [${login.verificationUrl}](${login.verificationUrl}) and enter the code **${login.userCode}**.` }
  return { message: 'Signed in to Codex.' }
}

/** The server takes the event in the snake_case form in which Codex records it. */
function reviewEvent({ turnId, reviewId, targetItemId, startedAtMs, completedAtMs, decisionSource, review: outcome, action }: AutoReview) {
  return {
    id: reviewId,
    target_item_id: targetItemId ?? null,
    turn_id: turnId,
    started_at_ms: startedAtMs,
    completed_at_ms: completedAtMs,
    status: outcome.status,
    risk_level: outcome.riskLevel ?? null,
    user_authorization: outcome.userAuthorization ?? null,
    rationale: outcome.rationale ?? null,
    decision_source: decisionSource,
    action: snakeCase(action),
  }
}

/** Keys at every level, and the few values that name a kind of thing. */
function snakeCase(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(snakeCase)
  if (!value || typeof value !== 'object') return value
  const snake = (name: string) => name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`)
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [snake(key), (key === 'type' || key === 'source') && typeof entry === 'string' ? snake(entry) : snakeCase(entry)]))
}
